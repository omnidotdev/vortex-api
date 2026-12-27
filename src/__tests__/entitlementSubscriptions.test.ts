import { describe, expect, test } from "bun:test";

import { PgDialect } from "drizzle-orm/pg-core";

import seedEventSubscriptions, {
  AETHER_ENTITLEMENT_TRANSFORM,
  entitlementReceivers,
  entitlementSubscription,
  seedEntitlementSubscriptions,
} from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";
import { openTargetUrl } from "lib/subscriptions/targetUrl";

import type { SQL } from "drizzle-orm";
import type { EntitlementReceiver } from "lib/db/seeds/eventSubscriptions.seed";

const PLATFORM_ORG = "platform-org";
const OTHER_ORG = "other-org";

/** The hand-registered rows as they are live: data mode, untyped transform */
const DATA_MODE_TRANSFORM = `{
  "eventType": type,
  "entityType": "billingAccount",
  "entityId": billingAccountId,
  "productId": appId
}`;

const RECEIVERS = [
  ["arbor-entitlements", "https://api.arbor.omni.dev/webhooks/entitlements"],
  ["runa-entitlements", "https://api.runa.omni.dev/webhooks/entitlements"],
  [
    "backfeed-entitlements",
    "https://api.backfeed.omni.dev/webhooks/entitlements",
  ],
  ["synapse-entitlements", "https://api.synapse.omni.dev/webhooks/billing"],
  ["vortex-entitlements", "https://api.vortex.omni.dev/webhooks/entitlements"],
] as const;

type Row = Record<string, unknown> & {
  id: string;
  name: string;
  organizationId: string;
};

const dialect = new PgDialect();

/** The values a drizzle condition binds, in order */
const paramsOf = (where: SQL) => dialect.sqlToQuery(where).params;

/**
 * An in-memory event_subscription table answering the queries the seed makes,
 * matched on the values each drizzle condition binds: (name, organization) for
 * a lookup, the id for an update, the names then the organization for a delete
 */
const fakeDb = (rows: Row[]) => {
  const inserted: Row[] = [];

  return {
    rows,
    inserted,
    db: {
      query: {
        eventSubscriptionTable: {
          findFirst: async ({ where }: { where: SQL }) => {
            const [name, organizationId] = paramsOf(where);
            const row = rows.find(
              (r) => r.name === name && r.organizationId === organizationId,
            );
            return row ? { id: row.id } : undefined;
          },
        },
      },
      // no deletion subscriptions, so the seed has no retry policy to raise
      select: () => ({ from: () => ({ where: async () => [] }) }),
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async (where: SQL) => {
            const [id] = paramsOf(where);
            const row = rows.find((r) => r.id === id);
            if (row) Object.assign(row, values);
          },
        }),
      }),
      insert: () => ({
        values: async (values: Omit<Row, "id">) => {
          const row = { id: crypto.randomUUID(), ...values } as Row;
          rows.push(row);
          inserted.push(row);
        },
      }),
      delete: () => ({
        where: (where: SQL) => ({
          returning: async () => {
            const params = paramsOf(where);
            const organizationId = params.at(-1);
            const names = params.slice(0, -1);
            const removed = rows.filter(
              (r) =>
                names.includes(r.name) && r.organizationId === organizationId,
            );
            for (const r of removed) rows.splice(rows.indexOf(r), 1);
            return removed.map(({ name }) => ({ name }));
          },
        }),
      }),
    },
  };
};

/** The five live rows, each with its own id and secret, plus bystanders */
const liveRows = (): Row[] => [
  ...RECEIVERS.map(([name, targetUrl], i) => ({
    id: `id-${name}`,
    name,
    organizationId: PLATFORM_ORG,
    sourcePattern: null,
    typePattern: "aether.entitlement.*",
    targetUrl,
    hmacSecret: `secret-${i}`,
    signatureHeader: "x-billing-signature",
    payloadMode: "data",
    transform: DATA_MODE_TRANSFORM,
    enabled: true,
  })),
  // Same name under another organization, which the seed must never touch
  {
    id: "id-other-org-arbor",
    name: "arbor-entitlements",
    organizationId: OTHER_ORG,
    hmacSecret: "other-secret",
    payloadMode: "data",
    transform: DATA_MODE_TRANSFORM,
  },
];

const receiversWithoutEnv = (): EntitlementReceiver[] =>
  entitlementReceivers().map(({ apiUrl: _url, secret: _secret, ...r }) => r);

const expectSwitchedInPlace = (rows: Row[]) => {
  const before = liveRows();

  RECEIVERS.forEach(([name, targetUrl], i) => {
    const row = rows.find(
      (r) => r.name === name && r.organizationId === PLATFORM_ORG,
    );

    expect(row).toMatchObject({
      id: `id-${name}`,
      hmacSecret: `secret-${i}`,
      targetUrl,
      sourcePattern: "omni.aether",
      typePattern: "aether.entitlement.*",
      signatureHeader: "x-billing-signature",
      payloadMode: "envelope",
      transform: AETHER_ENTITLEMENT_TRANSFORM,
      enabled: true,
    });
  });

  expect(rows.find((r) => r.id === "id-other-org-arbor")).toEqual(
    before.find((r) => r.id === "id-other-org-arbor") as Row,
  );
};

describe("entitlement receiver subscriptions", () => {
  test("manage exactly the five hand-registered rows", () => {
    expect(entitlementReceivers().map((r) => r.name)).toEqual(
      RECEIVERS.map(([name]) => name),
    );
  });

  test("update the five rows in place to envelope, keeping ids, secrets and targets", async () => {
    const { db, rows, inserted } = fakeDb(liveRows());

    const result = await seedEntitlementSubscriptions(
      db,
      PLATFORM_ORG,
      receiversWithoutEnv(),
    );

    expect(result).toEqual({ updated: 5, created: 0, skipped: [] });
    expect(inserted).toEqual([]);
    expectSwitchedInPlace(rows);
  });

  test("the boot seed switches the live rows without rotating a secret", async () => {
    // As deployed: no receiver secret is configured, so every row keeps its own
    for (const { secret } of entitlementReceivers())
      expect(secret).toBeUndefined();

    const { db, rows, inserted } = fakeDb(liveRows());

    await seedEventSubscriptions(db, PLATFORM_ORG);

    expect(inserted.map((r) => r.name)).not.toContain("arbor-entitlements");
    expectSwitchedInPlace(rows);
  });

  test("a configured secret and URL replace only that row's", async () => {
    const { db, rows } = fakeDb(liveRows());
    const receivers = receiversWithoutEnv().map((r) =>
      r.name === "runa-entitlements"
        ? { ...r, apiUrl: "https://runa.example/", secret: "runa-secret" }
        : r,
    );

    await seedEntitlementSubscriptions(db, PLATFORM_ORG, receivers);

    const runa = rows.find((r) => r.name === "runa-entitlements");
    // the target is sealed when ENCRYPTION_KEY is set, so compare it opened
    expect({
      ...runa,
      targetUrl: openTargetUrl(String(runa?.targetUrl)),
    }).toMatchObject({
      id: "id-runa-entitlements",
      hmacSecret: "runa-secret",
      targetUrl: "https://runa.example/webhooks/entitlements",
      payloadMode: "envelope",
    });
    expect(rows.find((r) => r.name === "arbor-entitlements")).toMatchObject({
      hmacSecret: "secret-0",
    });
  });

  test("create a missing row only when its target and secret are configured", async () => {
    const { db, inserted } = fakeDb([]);
    const receivers = receiversWithoutEnv().map((r) =>
      r.name === "synapse-entitlements"
        ? { ...r, apiUrl: "https://synapse.example", secret: "s" }
        : r,
    );

    const result = await seedEntitlementSubscriptions(
      db,
      PLATFORM_ORG,
      receivers,
    );

    expect(result.created).toBe(1);
    expect(result.skipped).toHaveLength(4);
    expect(
      inserted.map((row) => ({
        ...row,
        targetUrl: openTargetUrl(String(row.targetUrl)),
      })),
    ).toEqual([
      expect.objectContaining({
        name: "synapse-entitlements",
        organizationId: PLATFORM_ORG,
        targetUrl: "https://synapse.example/webhooks/billing",
        hmacSecret: "s",
        payloadMode: "envelope",
      }),
    ]);
  });

  test("match the emitted entitlement types and nothing broader", () => {
    const [receiver] = receiversWithoutEnv();
    const { typePattern } = entitlementSubscription(
      receiver as EntitlementReceiver,
    );

    for (const type of [
      "aether.entitlement.updated",
      "aether.entitlement.deleted",
    ])
      expect(matchGlobPattern(typePattern, type)).toBe(true);
    expect(matchGlobPattern(typePattern, "aether.billing.suspended")).toBe(
      false,
    );
  });
});
