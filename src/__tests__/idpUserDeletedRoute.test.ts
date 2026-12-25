/**
 * `POST /webhooks/idp` with `user.deleted`, mounted the way the server mounts
 * it: behind the global request-id derive, error and security-header hooks,
 * CORS, and the rate limiter, under the `/webhooks` prefix. A global hook that
 * reads `body` makes Elysia parse a JSON body before the route runs, so one is
 * mounted too: the route must still verify the signature over the exact bytes
 * sent
 */

import { describe, expect, it, mock } from "bun:test";
import { createHmac } from "node:crypto";

import { cors } from "@elysiajs/cors";
import { Elysia } from "elysia";

import type { MembershipStore } from "lib/idp/membershipStore";

// The handler persists each delivery through the server's events client;
// without one it skips that, so the server itself never starts here
mock.module("server", () => ({ eventsClient: null }));

const { createRateLimit } = await import("rateLimit");
const { createIdpWebhook } = await import("lib/idp/webhooks");

const SECRET = "test-idp-secret";
const ALICE = "8a1f8f3e-2f4a-4c55-9a3e-0b6b9d1c2e3f";

/** Store fake: one account, deleted once */
const accountStore = () => {
  const accounts = new Set([ALICE]);
  const calls: string[] = [];
  const store = {
    deleteAccountData: async (idpUserId: string) => {
      calls.push(idpUserId);
      return accounts.delete(idpUserId);
    },
  } as unknown as MembershipStore;
  return { store, accounts, calls };
};

/** The app, with `secret: null` for a deployment that has none */
const createApp = (store: MembershipStore, secret: string | null = SECRET) =>
  new Elysia()
    .derive(() => ({ requestId: "test-request" }))
    .onError(() => undefined)
    .onAfterHandle(({ set, requestId }) => {
      set.headers["X-Request-Id"] = requestId;
    })
    .use(cors({ origin: ["http://localhost"] }))
    .use(createRateLimit())
    // reads `body`, so Elysia parses it before the route
    .onBeforeHandle(({ body }) => {
      void body;
    })
    .use(
      new Elysia({ prefix: "/webhooks" }).use(
        createIdpWebhook({ secret: secret ?? undefined, store }),
      ),
    );

const sign = (body: string, secret = SECRET) =>
  createHmac("sha256", secret).update(body).digest("hex");

const deliver = (
  app: ReturnType<typeof createApp>,
  body: string,
  signature?: string,
) =>
  app.handle(
    new Request("http://localhost/webhooks/idp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-idp-event": "user.deleted",
        ...(signature ? { "x-idp-signature": signature } : {}),
      },
      body,
    }),
  );

// Spacing a re-serialized body would not keep, so only the raw bytes verify
const deletion = (userId = ALICE) =>
  `{"eventType":"user.deleted",  "userId":"${userId}","timestamp":"2026-12-25T12:00:00.000Z"}`;

describe("user.deleted at /webhooks/idp behind the server's plugins", () => {
  it("verifies the raw bytes and deletes the account", async () => {
    const { store, accounts, calls } = accountStore();
    const body = deletion();

    const response = await deliver(createApp(store), body, sign(body));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true });
    expect(calls).toEqual([ALICE]);
    expect(accounts.size).toBe(0);
  });

  it("acknowledges a redelivery, which finds nothing left to delete", async () => {
    const { store, calls } = accountStore();
    const app = createApp(store);
    const body = deletion();

    expect((await deliver(app, body, sign(body))).status).toBe(200);
    expect((await deliver(app, body, sign(body))).status).toBe(200);
    expect(calls).toEqual([ALICE, ALICE]);
  });

  it("refuses an unsigned delivery", async () => {
    const { store, calls } = accountStore();

    const response = await deliver(createApp(store), deletion());

    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("refuses a signature made with another secret", async () => {
    const { store, calls } = accountStore();
    const body = deletion();

    const response = await deliver(
      createApp(store),
      body,
      sign(body, "guessed-secret"),
    );

    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("refuses a signature over different bytes", async () => {
    const { store, calls } = accountStore();
    const body = deletion();

    const response = await deliver(createApp(store), body, sign(`${body} `));

    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("refuses every delivery when no secret is configured", async () => {
    const { store, calls } = accountStore();
    const body = deletion();

    const response = await deliver(createApp(store, null), body, sign(body));

    expect(response.status).toBe(503);
    expect(calls).toEqual([]);
  });

  it("refuses a user id that is not a Gatekeeper id", async () => {
    const { store, calls } = accountStore();
    const body = deletion("not-a-uuid");

    const response = await deliver(createApp(store), body, sign(body));

    expect(response.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("answers 500 when the deletion fails, so Vortex retries it", async () => {
    const store = {
      deleteAccountData: async () => {
        throw new Error("db down");
      },
    } as unknown as MembershipStore;
    const body = deletion();

    const response = await deliver(createApp(store), body, sign(body));

    expect(response.status).toBe(500);
  });
});
