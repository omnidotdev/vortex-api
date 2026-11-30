/**
 * Email suppression lookup (POST /api/v1/email-suppressions/check).
 *
 * The suppression list is global PII kept off GraphQL, so the mail pipeline
 * reads it only through this route. It must accept the dedicated lookup key
 * and nothing else (not the internal service secret, which the worker's
 * workflow templates must never hold), and must tell a lookup that did not
 * happen (401, 503) apart from an address that is not suppressed
 */

import { describe, expect, it, mock, spyOn } from "bun:test";

import { Elysia } from "elysia";

import {
  EMAIL_SUPPRESSION_LOOKUP_PATH,
  MAX_EMAIL_LENGTH,
  MAX_EMAIL_SUPPRESSION_LOOKUP,
} from "lib/email/suppression";
import logger from "lib/logger";
import {
  createEmailSuppressionRoutes,
  isSuppressionLookupRequest,
  parseLookupEmails,
} from "routes/emailSuppressions";

const LOOKUP_KEY = "k".repeat(48);

/** The routes mounted under the REST prefix, over a fake suppression list */
const lookupApi = (
  options: { lookupKey?: string; list?: string[]; fail?: boolean } = {},
) => {
  const { list = ["blocked@acme.test"], fail = false } = options;
  // An explicit `lookupKey: undefined` means unconfigured, not the default
  const lookupKey = "lookupKey" in options ? options.lookupKey : LOOKUP_KEY;
  const asked: string[][] = [];
  const app = new Elysia({ prefix: "/api/v1" }).use(
    createEmailSuppressionRoutes({
      lookupKey,
      findSuppressed: async (emails) => {
        asked.push(emails);
        if (fail) throw new Error("relation does not exist (a@acme.test)");
        return emails.filter((email) => list.includes(email));
      },
    }),
  );
  return { app, asked };
};

const lookupRequest = (
  rawBody: string,
  authorization: string | null = `Bearer ${LOOKUP_KEY}`,
) =>
  new Request(`http://localhost${EMAIL_SUPPRESSION_LOOKUP_PATH}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(authorization ? { Authorization: authorization } : {}),
    },
    body: rawBody,
  });

const check = (
  app: { handle: (request: Request) => Promise<Response> },
  body: unknown,
  authorization: string | null = `Bearer ${LOOKUP_KEY}`,
) => app.handle(lookupRequest(JSON.stringify(body), authorization));

describe("POST /api/v1/email-suppressions/check", () => {
  it("answers which addresses are suppressed, matched trimmed and lowercased", async () => {
    const { app, asked } = lookupApi();

    const res = await check(app, {
      emails: [" Blocked@Acme.test", "owner@acme.test", "blocked@acme.test"],
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ suppressed: ["blocked@acme.test"] });
    // One query, each address once, normalized
    expect(asked).toEqual([["blocked@acme.test", "owner@acme.test"]]);
  });

  it("answers an empty list when no address is suppressed", async () => {
    const { app } = lookupApi();

    const res = await check(app, { emails: ["owner@acme.test"] });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ suppressed: [] });
  });

  it("refuses a missing or wrong key with 401, without reading the list", async () => {
    const { app, asked } = lookupApi();

    for (const authorization of [
      null,
      "",
      LOOKUP_KEY,
      `Bearer ${LOOKUP_KEY}x`,
      "Bearer omni_tenantkey",
    ]) {
      const res = await check(
        app,
        { emails: ["blocked@acme.test"] },
        authorization,
      );
      expect(res.status).toBe(401);
    }
    expect(asked).toEqual([]);
  });

  it("refuses the internal service secret: the lookup key is its only credential", async () => {
    const { app, asked } = lookupApi();
    const internalSecret = process.env.INTERNAL_API_SECRET;
    expect(internalSecret).toBeTruthy();

    const res = await check(
      app,
      { emails: ["blocked@acme.test"] },
      `Bearer ${internalSecret}`,
    );

    expect(res.status).toBe(401);
    expect(asked).toEqual([]);
  });

  it("answers 503, not an empty list, when no lookup key is configured", async () => {
    for (const lookupKey of [undefined, ""]) {
      const { app, asked } = lookupApi({ lookupKey });

      const res = await check(app, { emails: ["blocked@acme.test"] }, "");

      expect(res.status).toBe(503);
      expect(asked).toEqual([]);
    }
  });

  it("answers 500 when the list cannot be read, without echoing the error", async () => {
    const { app } = lookupApi({ fail: true });

    const res = await check(app, { emails: ["blocked@acme.test"] });

    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("@acme.test");
  });

  it("rejects a malformed or oversized batch", async () => {
    const { app, asked } = lookupApi();
    const tooMany = Array.from(
      { length: MAX_EMAIL_SUPPRESSION_LOOKUP + 1 },
      (_, i) => `user${i}@acme.test`,
    );

    for (const body of [
      {},
      { emails: [] },
      { emails: "blocked@acme.test" },
      { emails: [42] },
      { emails: tooMany },
      { emails: [`${"a".repeat(320)}@acme.test`] },
    ]) {
      const res = await check(app, body);
      expect(res.status).toBe(400);
    }
    const notJson = await app.handle(lookupRequest("emails=a@acme.test"));
    expect(notJson.status).toBe(400);
    expect(asked).toEqual([]);
  });

  it("checks the key before the body: a stranger's junk gets 401 and is never read", async () => {
    const { app, asked } = lookupApi();
    const warn = spyOn(logger, "warn");
    const error = spyOn(logger, "error");
    const junk = '{"emails": ["secret-junk@acme.test"], "x": [[[[';

    for (const authorization of [
      null,
      "Bearer wrong",
      `Bearer ${LOOKUP_KEY}x`,
    ]) {
      const request = lookupRequest(junk, authorization);

      const res = await app.handle(request);

      expect(res.status).toBe(401);
      expect(await res.text()).not.toContain("secret-junk");
      // The body stream was never consumed, so nothing could parse or log it
      expect(request.bodyUsed).toBe(false);
    }
    expect(asked).toEqual([]);
    const logged = JSON.stringify([...warn.mock.calls, ...error.mock.calls]);
    expect(logged).not.toContain("secret-junk");
    mock.restore();
  });

  it("accepts a full batch", async () => {
    const { app } = lookupApi();
    const full = [
      ...Array.from(
        { length: MAX_EMAIL_SUPPRESSION_LOOKUP - 1 },
        (_, i) => `user${i}@acme.test`,
      ),
      "blocked@acme.test",
    ];

    const res = await check(app, { emails: full });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ suppressed: ["blocked@acme.test"] });
  });
});

describe("parseLookupEmails", () => {
  it("normalizes and dedupes a valid body", () => {
    expect(
      parseLookupEmails({ emails: [" A@Acme.test", "a@acme.test", " "] }),
    ).toEqual(["a@acme.test"]);
  });

  it("refuses anything but a bounded list of bounded strings", () => {
    for (const body of [
      undefined,
      null,
      "a@acme.test",
      [],
      { emails: null },
      { emails: [] },
      { emails: ["a@acme.test", 7] },
      { emails: ["x".repeat(MAX_EMAIL_LENGTH + 1)] },
      {
        emails: Array.from(
          { length: MAX_EMAIL_SUPPRESSION_LOOKUP + 1 },
          (_, i) => `u${i}@acme.test`,
        ),
      },
    ]) {
      expect(parseLookupEmails(body)).toBeNull();
    }
  });
});

describe("isSuppressionLookupRequest (rate limit exemption)", () => {
  it("matches only a lookup carrying the lookup key", () => {
    expect(
      isSuppressionLookupRequest(
        EMAIL_SUPPRESSION_LOOKUP_PATH,
        `Bearer ${LOOKUP_KEY}`,
        LOOKUP_KEY,
      ),
    ).toBe(true);
  });

  it("does not exempt another path, another key, or an unset key", () => {
    expect(
      isSuppressionLookupRequest(
        "/api/v1/events",
        `Bearer ${LOOKUP_KEY}`,
        LOOKUP_KEY,
      ),
    ).toBe(false);
    expect(
      isSuppressionLookupRequest(
        EMAIL_SUPPRESSION_LOOKUP_PATH,
        "Bearer wrong",
        LOOKUP_KEY,
      ),
    ).toBe(false);
    expect(
      isSuppressionLookupRequest(
        EMAIL_SUPPRESSION_LOOKUP_PATH,
        LOOKUP_KEY,
        LOOKUP_KEY,
      ),
    ).toBe(false);
    expect(
      isSuppressionLookupRequest(
        EMAIL_SUPPRESSION_LOOKUP_PATH,
        null,
        LOOKUP_KEY,
      ),
    ).toBe(false);
    for (const unset of [undefined, ""]) {
      expect(
        isSuppressionLookupRequest(
          EMAIL_SUPPRESSION_LOOKUP_PATH,
          "Bearer ",
          unset,
        ),
      ).toBe(false);
    }
  });
});
