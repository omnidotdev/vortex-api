/**
 * Entitlement events must drop exactly the cache entries the billing provider
 * keeps for the affected workspace. The real Aether provider is used (only
 * Aether's HTTP API is faked) so the test exercises the provider's own cache
 * keys, which is where a mismatch would hide
 */

import {
  afterAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { createHmac } from "node:crypto";

import { createBillingProvider } from "@omnidotdev/providers/billing";

const SECRET = "test-billing-webhook-secret";
const AETHER_URL = "http://aether.test";

const ORG_A = "org-a";
const ORG_B = "org-b";
const ACCOUNT_A = "billing-account-a";
const ACCOUNT_B = "billing-account-b";

const billingAccounts: Record<string, string> = {
  [ORG_A]: ACCOUNT_A,
  [ORG_B]: ACCOUNT_B,
};

/** Tier Aether currently reports per workspace */
const tiers: Record<string, string> = {};

/** Aether entitlement fetches per workspace */
const fetches: Record<string, number> = {};

const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== AETHER_URL) return realFetch(input, init);

  // /entitlements/:appId/:entityType/:entityId
  const [, , appId, entityType, entityId = ""] = url.pathname.split("/");
  fetches[entityId] = (fetches[entityId] ?? 0) + 1;

  return Response.json({
    billingAccountId: billingAccounts[entityId],
    entityType,
    entityId,
    appId,
    entitlementVersion: 1,
    entitlements: [{ featureKey: "tier", value: tiers[entityId] }],
  });
}) as typeof fetch;

const realEnvConfig = await import("lib/config/env.config");
mock.module("lib/config/env.config", () => ({
  ...realEnvConfig,
  BILLING_WEBHOOK_SECRET: SECRET,
}));

const { createEntitlementsResolver, entitlementCacheTarget, tierOf } =
  await import("lib/entitlements/resolve");
const { createEntitlementsWebhook } = await import("lib/entitlements/webhooks");
const { default: logger } = await import("lib/logger");

afterAll(() => {
  globalThis.fetch = realFetch;
  mock.restore();
});

/** The real Aether billing provider, its HTTP faked above */
const billing = createBillingProvider({
  provider: "aether",
  baseUrl: AETHER_URL,
  serviceApiKey: "test-service-key",
  appId: "vortex",
});

const resolver = createEntitlementsResolver({ billing, appId: "vortex" });

/** Billing accounts recorded per delivery, with the workspaces given */
const synced: Array<[string, string[]]> = [];

/** Audit events published per delivery */
const published: unknown[] = [];

const webhook = createEntitlementsWebhook({
  invalidate: resolver.invalidate,
  syncBillingAccount: async (billingAccountId, organizationIds) => {
    synced.push([billingAccountId, organizationIds]);
  },
  publish: async (event) => {
    published.push(event);
  },
});

const tierFor = async (organizationId: string) =>
  tierOf(await resolver.resolve(organizationId), "vortex");

const send = (body: unknown, signature?: string | null) => {
  const raw = typeof body === "string" ? body : JSON.stringify(body);

  return webhook.handle(
    new Request("http://localhost/entitlements", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(signature === null
          ? {}
          : {
              "x-billing-signature":
                signature ??
                createHmac("sha256", SECRET).update(raw).digest("hex"),
            }),
      },
      body: raw,
    }),
  );
};

/** A Vortex envelope delivery of an Aether entitlement event */
const envelope = (data: Record<string, unknown>, type = "updated") => ({
  specversion: "1.0",
  id: crypto.randomUUID(),
  type: `aether.entitlement.${type}`,
  source: "omni.aether",
  time: new Date().toISOString(),
  // The platform org that emitted the event, never the customer workspace
  organizationid: ORG_B,
  data: { appId: "vortex", featureKey: "tier", version: 2, ...data },
});

/** The flat shape the envelope-mode subscription transform delivers */
const transformed = (billingAccountId: string, type = "updated") => ({
  eventType: `entitlement.${type}`,
  entityType: "billingAccount",
  entityId: billingAccountId,
  productId: "vortex",
  featureKey: "tier",
  value: "team",
  version: 2,
  timestamp: new Date().toISOString(),
  billingAccountId,
});

beforeEach(async () => {
  tiers[ORG_A] = "pro";
  tiers[ORG_B] = "pro";

  // Warm both workspaces' caches
  await tierFor(ORG_A);
  await tierFor(ORG_B);

  fetches[ORG_A] = 0;
  fetches[ORG_B] = 0;
  synced.length = 0;
  published.length = 0;
});

const expectRefetched = async (expected: Record<string, number>) => {
  await tierFor(ORG_A);
  await tierFor(ORG_B);
  expect(fetches).toMatchObject(expected);
};

const expectNothingRefetched = async () => {
  await expectRefetched({ [ORG_A]: 0, [ORG_B]: 0 });
  expect(synced).toEqual([]);
};

describe("entitlement events invalidate cached plan limits", () => {
  test("serves repeat reads from the cache", async () => {
    await expectNothingRefetched();
  });

  test("an envelope for a workspace's billing account refetches only that workspace", async () => {
    tiers[ORG_A] = "team";
    tiers[ORG_B] = "team";

    const res = await send(envelope({ billingAccountId: ACCOUNT_A }));
    expect(res.status).toBe(200);

    expect(await tierFor(ORG_A)).toBe("team");
    expect(fetches[ORG_A]).toBe(1);

    // Unrelated workspace keeps its cached (old) plan
    expect(await tierFor(ORG_B)).toBe("pro");
    expect(fetches[ORG_B]).toBe(0);

    // The billing account lands on the dropped workspace only
    expect(synced).toEqual([[ACCOUNT_A, [ORG_A]]]);
    expect(published).toHaveLength(1);
  });

  test("the envelope-mode transform shape refetches only that workspace", async () => {
    const res = await send(transformed(ACCOUNT_B, "deleted"));
    expect(res.status).toBe(200);

    await expectRefetched({ [ORG_A]: 0, [ORG_B]: 1 });
    expect(synced).toEqual([[ACCOUNT_B, [ORG_B]]]);
  });

  test("the data-mode transform shape (no eventType) still refetches", async () => {
    const { eventType: _untyped, ...flat } = transformed(ACCOUNT_A);
    const res = await send(flat);
    expect(res.status).toBe(200);

    await expectRefetched({ [ORG_A]: 1, [ORG_B]: 0 });
  });

  test("an event naming the workspace invalidates it directly", async () => {
    await send(envelope({ billingAccountId: "unseen", organizationId: ORG_B }));

    await expectRefetched({ [ORG_A]: 0, [ORG_B]: 1 });
    expect(synced).toEqual([["unseen", [ORG_B]]]);
  });

  test("a plan change also forgets the plan kept for an Aether outage", async () => {
    let up = true;
    const plan = {
      billingAccountId: ACCOUNT_A,
      entitlements: [{ featureKey: "tier", value: "team" }],
    } as never;
    const outage = createEntitlementsResolver({
      billing: {
        getEntitlementsResult: async () =>
          up
            ? { status: "success", data: plan }
            : { status: "unavailable", error: "down" },
        invalidateCache: () => {},
      },
      appId: "vortex",
    });

    await outage.resolve(ORG_A);
    up = false;
    expect(await outage.resolve(ORG_A)).toBe(plan);

    // Aether is now down: the pre-change plan must not be served
    expect(outage.invalidate({ billingAccountId: ACCOUNT_A })).toEqual({
      workspaces: [ORG_A],
      cleared: 1,
    });
    expect(await outage.resolve(ORG_A)).toBeNull();
  });
});

describe("the read path and the entitlement handler share one cache key", () => {
  const ORG_C = "org-c";
  const ACCOUNT_C = "billing-account-c";

  billingAccounts[ORG_C] = ACCOUNT_C;

  /**
   * Read workspace C through the real read path, send `event` through the real
   * handler, then read again
   * @returns The arguments the read path and the handler keyed the provider
   * cache on, and how many reads after the event reached Aether
   */
  const readThenSend = async (event: unknown) => {
    // Start cold so the first read writes the provider cache entry
    billing.clearCache?.();

    const read = spyOn(billing, "getEntitlementsResult");
    const invalidate = spyOn(billing, "invalidateCache");

    try {
      fetches[ORG_C] = 0;
      await tierFor(ORG_C);
      await tierFor(ORG_C);
      // The second read was served from the cache entry the first one wrote
      expect(fetches[ORG_C]).toBe(1);

      const res = await send(event);
      expect(res.status).toBe(200);

      fetches[ORG_C] = 0;
      await tierFor(ORG_C);

      return {
        readArgs: read.mock.calls,
        clearArgs: invalidate.mock.calls,
        refetched: fetches[ORG_C],
      };
    } finally {
      read.mockRestore();
      invalidate.mockRestore();
    }
  };

  test.each([
    ["names the workspace's billing account", { billingAccountId: ACCOUNT_C }],
    [
      "names the workspace",
      { billingAccountId: "unseen", organizationId: ORG_C },
    ],
  ])("an event that %s clears the key the read wrote", async (_label, data) => {
    const { readArgs, clearArgs, refetched } = await readThenSend(
      envelope(data),
    );

    // Both sides key on the shared helper's target, so neither can change its
    // key shape alone
    const { entityType, entityId } = entitlementCacheTarget(ORG_C);

    expect(readArgs).toEqual([
      [entityType, entityId, "vortex"],
      [entityType, entityId, "vortex"],
      [entityType, entityId, "vortex"],
    ]);
    expect(clearArgs).toEqual([[entityType, entityId]]);

    // The provider cache entry the read wrote is gone
    expect(refetched).toBe(1);
  });
});

describe("the cleared-entries log line", () => {
  /** Capture what the handler logs while sending */
  const logged = async (sending: () => Promise<unknown>) => {
    const info = spyOn(logger, "info").mockImplementation(() => logger);
    try {
      await sending();
      return info.mock.calls
        .map(([message]) => String(message))
        .filter((line) => line.startsWith("Entitlement "));
    } finally {
      info.mockRestore();
    }
  };

  test("counts the live cached entries a change removed", async () => {
    expect(
      await logged(() => send(envelope({ billingAccountId: ACCOUNT_A }))),
    ).toEqual([
      "Entitlement entitlement.updated cleared 1 cached limit entries for 1 workspace(s)",
    ]);

    // The entry is gone, so a repeat clears nothing
    expect(
      await logged(() => send(envelope({ billingAccountId: ACCOUNT_A }))),
    ).toEqual([
      "Entitlement entitlement.updated cleared 0 cached limit entries for 1 workspace(s)",
    ]);
  });

  test("an account never read here clears nothing", async () => {
    expect(
      await logged(() => send(envelope({ billingAccountId: "never-read" }))),
    ).toEqual([
      "Entitlement entitlement.updated cleared 0 cached limit entries for 0 workspace(s)",
    ]);
  });
});

describe("ignored entitlement events keep every cache", () => {
  test("rejects an unsigned event", async () => {
    const res = await send(envelope({ billingAccountId: ACCOUNT_A }), null);
    expect(res.status).toBe(401);
    await expectNothingRefetched();
  });

  test("rejects a forged signature", async () => {
    const res = await send(
      envelope({ billingAccountId: ACCOUNT_A }),
      "0".repeat(64),
    );
    expect(res.status).toBe(401);
    await expectNothingRefetched();
  });

  test("rejects a body that is not JSON", async () => {
    const res = await send("{not json");
    expect(res.status).toBe(400);
    await expectNothingRefetched();
  });

  test.each([
    ["an array", [ACCOUNT_A]],
    ["a JSON string", JSON.stringify(ACCOUNT_A)],
    ["an empty object", {}],
    ["no ids", envelope({ billingAccountId: undefined })],
    ["blank ids", envelope({ billingAccountId: "", organizationId: "" })],
    ["a non-string id", envelope({ billingAccountId: { id: ACCOUNT_A } })],
  ])("ignores %s", async (_label, body) => {
    const res = await send(body);
    expect(res.status).toBe(200);
    await expectNothingRefetched();
    expect(published).toEqual([]);
  });

  test("ignores another product's entitlements", async () => {
    await send(envelope({ billingAccountId: ACCOUNT_A, appId: "runa" }));
    await expectNothingRefetched();
  });

  test("ignores events that are not entitlement changes", async () => {
    await send({
      ...envelope({ billingAccountId: ACCOUNT_A }),
      type: "aether.subscription.changed",
    });
    await expectNothingRefetched();
  });
});
