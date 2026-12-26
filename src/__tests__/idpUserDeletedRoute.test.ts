/**
 * `POST /webhooks/idp` with `user.deleted`, mounted the way the server mounts
 * it: behind the global request-id derive, error and security-header hooks,
 * CORS, and the rate limiter, under the `/webhooks` prefix. A global hook that
 * reads `body` makes Elysia parse a JSON body before the route runs, so one is
 * mounted too: the route must still verify the signature over the exact bytes
 * sent
 */

import { describe, expect, it, mock, spyOn } from "bun:test";
import { createHmac } from "node:crypto";

import { cors } from "@elysiajs/cors";
import { Elysia } from "elysia";

import type { MembershipStore } from "lib/idp/membershipStore";

// The handler persists each delivery through the server's events client,
// recorded here so the server itself never starts
const published: Array<{ organizationId: string; subject?: string }> = [];
mock.module("server", () => ({
  eventsClient: {
    publish: async (event: { organizationId: string; subject?: string }) => {
      published.push(event);
    },
  },
}));

const { createRateLimit } = await import("rateLimit");
const { createIdpWebhook } = await import("lib/idp/webhooks");
const { default: logger } = await import("lib/logger");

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

describe("organization.deleted at /webhooks/idp behind the server's plugins", () => {
  const PLATFORM = "platform-org";

  /** Store fake: workspaces whose data is deleted once */
  const workspaceStore = () => {
    const workspaces = new Set(["gk-org-1"]);
    const calls: string[] = [];
    const store = {
      deleteOrganizationData: async (organizationId: string) => {
        calls.push(organizationId);
        workspaces.delete(organizationId);
      },
    } as unknown as MembershipStore;
    return { store, workspaces, calls };
  };

  const appFor = (store: MembershipStore) =>
    new Elysia()
      .use(createRateLimit())
      .onBeforeHandle(({ body }) => {
        void body;
      })
      .use(
        new Elysia({ prefix: "/webhooks" }).use(
          createIdpWebhook({ secret: SECRET, store, platformOrgId: PLATFORM }),
        ),
      );

  const orgDeletion = (organizationId: string) =>
    JSON.stringify({
      eventType: "organization.deleted",
      organizationId,
      deletedAt: "2026-12-25T12:00:00.000Z",
      timestamp: "2026-12-25T12:00:00.000Z",
    });

  const send = (app: ReturnType<typeof appFor>, body: string) =>
    app.handle(
      new Request("http://localhost/webhooks/idp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-idp-signature": sign(body),
        },
        body,
      }),
    );

  it("deletes the workspace's data, and acknowledges a redelivery", async () => {
    const { store, workspaces, calls } = workspaceStore();
    const app = appFor(store);
    const body = orgDeletion("gk-org-1");

    expect((await send(app, body)).status).toBe(200);
    expect((await send(app, body)).status).toBe(200);
    expect(calls).toEqual(["gk-org-1", "gk-org-1"]);
    expect(workspaces.size).toBe(0);
  });

  it("refuses a missing or malformed workspace id", async () => {
    const { store, calls } = workspaceStore();
    const app = appFor(store);

    for (const body of [
      JSON.stringify({ eventType: "organization.deleted" }),
      orgDeletion(""),
      orgDeletion("org' or 1=1"),
      orgDeletion("x".repeat(129)),
    ]) {
      expect((await send(app, body)).status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it("records the deletion under the system workspace, not the deleted one", async () => {
    const { store } = workspaceStore();
    published.length = 0;

    expect((await send(appFor(store), orgDeletion("gk-org-1"))).status).toBe(
      200,
    );
    expect(published).toEqual([
      expect.objectContaining({
        organizationId: "system",
        subject: "organization.deleted",
      }),
    ]);
  });

  it("refuses a signed body that is not JSON", async () => {
    const { store, calls } = workspaceStore();

    expect((await send(appFor(store), "{not json")).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("never deletes the platform workspace", async () => {
    const { store, calls } = workspaceStore();

    const response = await send(appFor(store), orgDeletion(PLATFORM));

    expect(response.status).toBe(400);
    expect(calls).toEqual([]);
  });
});

describe("a signed known event missing its id is refused", () => {
  const store = {} as MembershipStore;
  const app = () =>
    new Elysia().use(
      new Elysia({ prefix: "/webhooks" }).use(
        createIdpWebhook({ secret: SECRET, store }),
      ),
    );

  const send = (event: Record<string, unknown>) => {
    const body = JSON.stringify({
      timestamp: "2026-12-25T12:00:00.000Z",
      ...event,
    });
    return app().handle(
      new Request("http://localhost/webhooks/idp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-idp-signature": sign(body),
        },
        body,
      }),
    );
  };

  for (const event of [
    { eventType: "user.deleted" },
    { eventType: "organization.created" },
    { eventType: "organization.deleted" },
    { eventType: "organization.updated", name: "Acme", slug: "acme" },
    { eventType: "member.added", userId: ALICE, role: "member" },
    { eventType: "member.removed", organizationId: "gk-org-1" },
    {
      eventType: "member.role_changed",
      organizationId: "gk-org-1",
      userId: "not-a-uuid",
      newRole: "admin",
    },
  ]) {
    it(`${event.eventType} without a valid id is a 400`, async () => {
      expect((await send(event)).status).toBe(400);
    });
  }
});

describe("a failed deletion is logged without the query's params", () => {
  it("logs the error's class and Postgres code, never its message", async () => {
    const leaky = Object.assign(
      new Error(
        'Failed query: delete from "user" params: alice@example.test,Alice',
      ),
      { name: "DrizzleQueryError", cause: { code: "40P01" } },
    );
    const store = {
      deleteAccountData: async () => {
        throw leaky;
      },
    } as unknown as MembershipStore;
    const errors = spyOn(logger, "error").mockImplementation(() => undefined);
    const body = deletion();

    try {
      const response = await deliver(createApp(store), body, sign(body));

      expect(response.status).toBe(500);
      const logged = JSON.stringify(errors.mock.calls);
      expect(logged).not.toContain("alice@example.test");
      expect(logged).not.toContain("Failed query");
      expect(logged).toContain("DrizzleQueryError");
      expect(logged).toContain("40P01");
    } finally {
      errors.mockRestore();
    }
  });
});
