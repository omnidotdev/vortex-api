/**
 * fractal-email-send seed guardrails.
 *
 * The Fractal notification workflow must email only actionable failure events
 * (build.failed, service.crashed, service.resource_warning). deploy.succeeded is
 * routine success with no Herald template: routing it produced a 400
 * ("Unknown templateId: deploy-succeeded") on every fleet deploy and spawned a
 * needless workflow run per event. These assertions pin that deploy.succeeded is
 * dropped at the routing layer AND that no render branch references the missing
 * template, so a future edit cannot silently re-introduce the storm.
 *
 * The send step also checks every recipient against the Vortex suppression
 * list first. It runs here the way the worker's in-process sandbox runs it,
 * against a fake suppression lookup, renderer, and Herald, so the recipients,
 * retries, and fail-closed outcomes asserted below are what production does
 */

import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";

import {
  SUPPRESSION_LOOKUP_RETRY_DELAYS_MS,
  eventWorkflows,
} from "lib/db/seeds/eventWorkflows.seed";
import {
  EMAIL_SUPPRESSION_LOOKUP_PATH,
  MAX_EMAIL_SUPPRESSION_LOOKUP,
} from "lib/email/suppression";

type Step = {
  id: string;
  code?: { sandbox: string; inputs: Record<string, unknown>; source: string };
};

type Json = Record<string, unknown>;

const def = eventWorkflows.find((w) => w.name === "fractal-email-send");

const sendStep = (def?.definition.steps as Step[] | undefined)?.find(
  (s) => s.id === "send-emails",
);

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const VORTEX = "http://vortex-api.test:4000";
const FRACTAL = "https://fractal.test";
const HERALD = "https://herald.test";
const LOOKUP_KEY = "lookup-key";

/** What the worker resolves the send step's inputs to for a crash event */
const crashInput = (input: Json = {}): Json => ({
  recipients: ["owner@acme.test", "Blocked@Acme.test "],
  eventType: "fractal.service.crashed",
  service: "web",
  project: "shop",
  owner: "Acme",
  phase: "CrashLoopBackOff",
  image: "registry.test/shop-web:abc123",
  commit: "abc123",
  memory_limit: "",
  memory_usage: "",
  domain: "",
  deadline: "",
  fractalAppUrl: FRACTAL,
  emailRenderSecret: "render-secret",
  heraldUrl: HERALD,
  heraldKey: "herald-key",
  heraldSender: "orders@send.omni.dev",
  senderAddress: "",
  vortexApiUrl: VORTEX,
  vortexApiKey: LOOKUP_KEY,
  ...input,
});

/** A fake suppression lookup, renderer, and Herald the step calls */
class Mailroom {
  /** The Vortex suppression list (normalized addresses) */
  list = new Set(["blocked@acme.test"]);
  /** Statuses the lookup answers with, one per call, before answering normally */
  lookupStatuses: number[] = [];
  /** How many lookups fail as network errors first */
  lookupNetworkErrors = 0;
  /** A body the lookup answers with instead of the list, when set */
  lookupBody?: unknown;
  lookups: { emails: string[]; authorization: string | null }[] = [];
  renders: Json[] = [];
  sent: { to: string; idempotencyKey: string }[] = [];

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Json) : {};
    if (url === `${VORTEX}${EMAIL_SUPPRESSION_LOOKUP_PATH}`) {
      const emails = body.emails as string[];
      this.lookups.push({
        emails,
        authorization: new Headers(init?.headers).get("authorization"),
      });
      if (this.lookupNetworkErrors > 0) {
        this.lookupNetworkErrors--;
        throw new TypeError("fetch failed");
      }
      const status = this.lookupStatuses.shift();
      if (status) return json({ error: "unavailable" }, status);
      if (this.lookupBody !== undefined) return json(this.lookupBody);
      return json({ suppressed: emails.filter((e) => this.list.has(e)) });
    }
    if (url === `${FRACTAL}/api/email/render`) {
      this.renders.push(body);
      return json({ subject: "web crashed", html: "<p>web crashed</p>" });
    }
    if (url === `${HERALD}/messages`) {
      this.sent.push({
        to: String(body.to),
        idempotencyKey: String(body.idempotencyKey),
      });
      return json({ id: `msg-${this.sent.length}`, status: "sent" });
    }
    return json({ error: `unexpected ${url}` }, 599);
  };

  /** Run the send step as the worker's native sandbox does */
  send = async (input: Json = {}) => {
    const fn = new AsyncFunction(
      "input",
      "trigger",
      "steps",
      "fetch",
      `"use strict";\n${sendStep?.code?.source ?? ""}`,
    );
    return (await fn(crashInput(input), { data: {} }, {}, this.fetch)) as Json;
  };
}

/** Every attempt the step makes at one lookup before giving up */
const ATTEMPTS = SUPPRESSION_LOOKUP_RETRY_DELAYS_MS.length + 1;

describe("fractal-email-send seed", () => {
  it("is seeded", () => {
    expect(def).toBeDefined();
  });

  it("excludes deploy.succeeded from routing while still gating on owner", () => {
    const route = def?.routes.find((r) => r.typePattern === "fractal.*");
    expect(route?.celCondition).toContain(
      'event.type != "fractal.deploy.succeeded"',
    );
    expect(route?.celCondition).toContain("has(event.data.owner)");
  });

  it("has no deploy-succeeded render branch", () => {
    expect(JSON.stringify(def?.definition)).not.toContain("deploy-succeeded");
  });

  it("still handles the actionable failure notifications", () => {
    const src = JSON.stringify(def?.definition);
    expect(src).toContain("build-failed");
    expect(src).toContain("service-crashed");
    expect(src).toContain("resource-warning");
  });

  it("emails custom domain ownership warnings with the domain and deadline", () => {
    const src = JSON.stringify(def?.definition);
    expect(src).toContain("domain.verification_failing");
    expect(src).toContain("domain-verification-failing");
    expect(src).toContain("domain.released");
    expect(src).toContain("domain-released");
    expect(src).toContain("event.data.domain");
    expect(src).toContain("event.data.deadline");
    expect(src).toContain("templateData.domain = domain");
  });

  it("links the service page at the @handle workspace route", async () => {
    const mailroom = new Mailroom();
    mailroom.list.clear();

    await mailroom.send();

    const templateData = mailroom.renders[0]?.templateData as Json;
    expect(templateData.fractalUrl).toBe(`${FRACTAL}/@acme/shop/services/web`);
    // The old /workspaces/<owner>/projects/<project> shape is not a Fractal route
    const src = JSON.stringify(def?.definition);
    expect(src).not.toContain("/workspaces/");
    expect(src).not.toContain("/projects/");
  });

  it("keys each Herald send by event, service, commit, and recipient", async () => {
    const mailroom = new Mailroom();
    mailroom.list.clear();

    await mailroom.send({ recipients: ["owner@acme.test"] });

    expect(mailroom.sent).toEqual([
      {
        to: "owner@acme.test",
        idempotencyKey: "fractal.service.crashed:web:abc123:owner@acme.test",
      },
    ]);
  });
});

describe("fractal-email-send suppression check", () => {
  afterEach(() => {
    // Restore any console spies a test installed
    mock.restore();
  });

  it("reads the lookup URL and key from the worker env, under an input name the worker's step log redacts", () => {
    const inputs = sendStep?.code?.inputs ?? {};
    expect(inputs.vortexApiUrl).toBe("{{ env.VORTEX_API_URL }}");
    expect(inputs.vortexApiKey).toBe("{{ env.VORTEX_API_KEY }}");
    // The worker redacts step inputs by name; a key under another name would be
    // written to the step log in the clear
    const keyInput = Object.entries(inputs).find(
      ([, value]) => value === "{{ env.VORTEX_API_KEY }}",
    )?.[0];
    expect(keyInput).toMatch(/apikey/i);
  });

  it("asks the lookup route, not GraphQL (the list is kept off GraphQL)", () => {
    const source = sendStep?.code?.source ?? "";
    expect(source).toContain(EMAIL_SUPPRESSION_LOOKUP_PATH);
    expect(source).not.toContain("emailSuppressions");
  });

  it("skips a suppressed recipient and sends the rest", async () => {
    const mailroom = new Mailroom();
    const log = spyOn(console, "log").mockImplementation(() => {});

    const result = await mailroom.send();

    expect(result).toEqual({
      sent: 1,
      suppressed: 1,
      suppressionCheck: "checked",
    });
    expect(mailroom.sent.map((s) => s.to)).toEqual(["owner@acme.test"]);
    // One lookup for the whole event, normalized, with the lookup key
    expect(mailroom.lookups).toEqual([
      {
        emails: ["owner@acme.test", "blocked@acme.test"],
        authorization: `Bearer ${LOOKUP_KEY}`,
      },
    ]);
    // The skip is counted, never logged by address
    const logged = log.mock.calls.flat().join(" ");
    expect(logged).toContain("skipped 1 suppressed recipients");
    expect(logged).not.toContain("blocked@acme.test");
  });

  it("sends to every recipient when none is suppressed", async () => {
    const mailroom = new Mailroom();
    mailroom.list.clear();

    const result = await mailroom.send();

    expect(result).toEqual({
      sent: 2,
      suppressed: 0,
      suppressionCheck: "checked",
    });
    expect(mailroom.sent.map((s) => s.to)).toEqual([
      "owner@acme.test",
      "Blocked@Acme.test ",
    ]);
  });

  it("looks recipients up in batches the lookup accepts", async () => {
    const mailroom = new Mailroom();
    const recipients = Array.from(
      { length: MAX_EMAIL_SUPPRESSION_LOOKUP + 50 },
      (_, i) => `user${i}@acme.test`,
    );
    recipients.push("blocked@acme.test");
    spyOn(console, "log").mockImplementation(() => {});

    const result = await mailroom.send({ recipients });

    expect(mailroom.lookups.map((l) => l.emails.length)).toEqual([
      MAX_EMAIL_SUPPRESSION_LOOKUP,
      51,
    ]);
    expect(result.sent).toBe(MAX_EMAIL_SUPPRESSION_LOOKUP + 50);
    expect(result.suppressed).toBe(1);
  });

  it("retries a lookup that fails for a moment, then sends", async () => {
    const mailroom = new Mailroom();
    mailroom.lookupStatuses = [503];
    mailroom.lookupNetworkErrors = 1;
    spyOn(console, "log").mockImplementation(() => {});

    const result = await mailroom.send();

    expect(mailroom.lookups).toHaveLength(ATTEMPTS);
    expect(result.suppressionCheck).toBe("checked");
    expect(mailroom.sent.map((s) => s.to)).toEqual(["owner@acme.test"]);
  });

  it("sends nothing and fails the run when the lookup keeps failing", async () => {
    for (const fail of [
      (m: Mailroom) => {
        m.lookupStatuses = Array(ATTEMPTS).fill(500);
      },
      (m: Mailroom) => {
        m.lookupNetworkErrors = ATTEMPTS;
      },
      (m: Mailroom) => {
        // A rollout still answering from the old API, which has no route
        m.lookupStatuses = Array(ATTEMPTS).fill(404);
      },
    ]) {
      const mailroom = new Mailroom();
      fail(mailroom);
      const error = spyOn(console, "error").mockImplementation(() => {});

      await expect(mailroom.send()).rejects.toThrow(
        "suppression lookup failed",
      );

      expect(mailroom.lookups).toHaveLength(ATTEMPTS);
      expect(mailroom.renders).toHaveLength(0);
      expect(mailroom.sent).toHaveLength(0);
      expect(error.mock.calls.flat().join(" ")).toContain(
        "suppression lookup failed",
      );
      error.mockRestore();
    }
  });

  it("does not retry a refused lookup, and sends nothing", async () => {
    spyOn(console, "error").mockImplementation(() => {});
    for (const status of [400, 401, 403]) {
      const mailroom = new Mailroom();
      mailroom.lookupStatuses = [status];

      await expect(mailroom.send()).rejects.toThrow(`(status ${status})`);

      expect(mailroom.lookups).toHaveLength(1);
      expect(mailroom.sent).toHaveLength(0);
    }
  });

  it("treats an unreadable answer as a failed lookup, not as no suppressions", async () => {
    spyOn(console, "error").mockImplementation(() => {});
    for (const body of [{}, { data: { emailSuppressions: null } }, null]) {
      const mailroom = new Mailroom();
      mailroom.lookupBody = body;

      await expect(mailroom.send()).rejects.toThrow("an unreadable answer");

      expect(mailroom.sent).toHaveLength(0);
    }
  });

  it("sends nothing when any batch of the lookup fails", async () => {
    const mailroom = new Mailroom();
    mailroom.lookupStatuses = [0, 401];
    spyOn(console, "error").mockImplementation(() => {});
    const recipients = Array.from(
      { length: MAX_EMAIL_SUPPRESSION_LOOKUP + 1 },
      (_, i) => `user${i}@acme.test`,
    );

    await expect(mailroom.send({ recipients })).rejects.toThrow("(status 401)");

    expect(mailroom.lookups).toHaveLength(2);
    expect(mailroom.sent).toHaveLength(0);
  });

  it("sends with Herald's suppressions only, and says so, when no lookup key is configured", async () => {
    const mailroom = new Mailroom();
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    const result = await mailroom.send({ vortexApiKey: "" });

    expect(mailroom.lookups).toHaveLength(0);
    expect(result).toEqual({
      sent: 2,
      suppressed: 0,
      suppressionCheck: "disabled",
    });
    expect(warn.mock.calls.flat().join(" ")).toContain(
      "VORTEX_API_KEY not set",
    );
  });

  it("does not look anyone up for an event it does not email", async () => {
    const mailroom = new Mailroom();

    const result = await mailroom.send({
      eventType: "fractal.project.reconciled",
    });

    expect(result).toEqual({ sent: 0, reason: "unknown event type" });
    expect(mailroom.lookups).toHaveLength(0);
  });
});
