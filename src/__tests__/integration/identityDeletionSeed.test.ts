/**
 * The boot seed's workspace and account deletion rows for Runa, Backfeed and
 * Synapse against a real database. Those rows were first registered by hand, so
 * the seed creates a missing one and leaves an existing one exactly as it is.
 *
 * Needs Postgres with the migrations applied at `DATABASE_URL` (CI provides
 * one); skipped when none is reachable
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "lib/db/schema";
import seedEventSubscriptions, {
  DELETION_RETRY_POLICY,
  ERASURE_RETRY_POLICY,
  identityDeletionReceivers,
  raiseDeletionRetryPolicy,
} from "lib/db/seeds/eventSubscriptions.seed";
import { openTargetUrl, targetColumns } from "lib/subscriptions/targetUrl";

const { eventSubscriptionTable } = schema;

const DATABASE_URL = process.env.DATABASE_URL ?? "";

/** Whether a migrated test database is reachable */
const databaseAvailable = await (async () => {
  const probe = new Pool({
    connectionString: DATABASE_URL,
    connectionTimeoutMillis: 2_000,
  });
  try {
    await probe.query("select 1");
    return true;
  } catch {
    console.warn("DATABASE_URL not reachable, identity seed tests skipped");
    return false;
  } finally {
    await probe.end();
  }
})();

const pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
const db = drizzle({ client: pool, schema, casing: "snake_case" });

/** The organization the boot seed writes for, and an unrelated one */
const PLATFORM = `org-platform-${randomUUID()}`;
const ELSEWHERE = `org-elsewhere-${randomUUID()}`;

/** Every receiver configured, with values unlike the hand-registered rows' */
const RECEIVERS = identityDeletionReceivers().map((receiver) => ({
  ...receiver,
  apiUrl: `https://new.${receiver.product}.example.test`,
  secret: `${receiver.product}-env-secret`,
}));

const NAMES = [
  "backfeed-idp-org-deleted",
  "backfeed-idp-user-deleted",
  "runa-idp-org-deleted",
  "runa-idp-user-deleted",
  "synapse-idp-org-deleted",
  "synapse-idp-user-deleted",
];

/**
 * A row as scripts/seedSubscriptions.ts registered it: no description or
 * source pattern, its own transform, and the workspace deletion in data mode
 */
const handRegistered = (name: string, organizationId = PLATFORM) => {
  const workspace = name.endsWith("-org-deleted");
  return {
    organizationId,
    name,
    typePattern: workspace
      ? "gatekeeper.organization.deleted"
      : "gatekeeper.user.deleted",
    ...targetColumns(
      `https://api.${name.split("-")[0]}.example.test/webhooks/idp`,
    ),
    hmacSecret: `${name}-live-secret`,
    signatureHeader: "x-idp-signature",
    payloadMode: workspace ? "data" : "envelope",
    transform: workspace
      ? '{ "eventType": "organization.deleted", "organizationId": organizationId, "deletedAt": $now() }'
      : '{ "eventType": $substringAfter(type, "gatekeeper."), "userId": data.userId }',
  };
};

const rowsOf = (organizationId: string) =>
  db
    .select()
    .from(eventSubscriptionTable)
    .where(eq(eventSubscriptionTable.organizationId, organizationId))
    .orderBy(eventSubscriptionTable.name);

/** The platform organization's deletion rows for these products */
const deletionRows = async () =>
  (await rowsOf(PLATFORM)).filter((row) => NAMES.includes(row.name));

describe.skipIf(!databaseAvailable)("identity deletion boot seed", () => {
  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "src/generated/drizzle" });
  });

  afterEach(async () => {
    await db
      .delete(eventSubscriptionTable)
      .where(
        inArray(eventSubscriptionTable.organizationId, [PLATFORM, ELSEWHERE]),
      );
  });

  test("an empty database gets every deletion subscription, enabled", async () => {
    await seedEventSubscriptions(db, PLATFORM, RECEIVERS);

    const rows = await deletionRows();

    expect(rows.map((row) => row.name)).toEqual(NAMES);
    for (const row of rows) {
      const product = row.name.split("-")[0];
      expect(row.enabled).toBe(true);
      expect(row.hmacSecret).toBe(`${product}-env-secret`);
      expect(openTargetUrl(row.targetUrl)).toBe(
        `https://new.${product}.example.test/webhooks/idp`,
      );
    }
  });

  test("existing rows keep everything but their retry policy, on every boot", async () => {
    await db.insert(eventSubscriptionTable).values(
      NAMES.map((name) => ({
        ...handRegistered(name),
        // one an operator turned off, which must stay off
        enabled: name !== "synapse-idp-user-deleted",
      })),
    );
    const before = await deletionRows();
    expect(before).toHaveLength(NAMES.length);

    await seedEventSubscriptions(db, PLATFORM, RECEIVERS);
    await seedEventSubscriptions(db, PLATFORM, RECEIVERS);

    expect(await deletionRows()).toEqual(
      before.map((row) => ({ ...row, ...DELETION_RETRY_POLICY })),
    );
  });

  test("only the missing rows are created", async () => {
    // Stored before targets were sealed: plaintext, with no hint
    await db.insert(eventSubscriptionTable).values({
      ...handRegistered("backfeed-idp-org-deleted"),
      targetUrl: "https://api.backfeed.example.test/webhooks/idp",
      targetHint: null,
    });
    const [existing] = await deletionRows();

    await seedEventSubscriptions(db, PLATFORM, RECEIVERS);

    const rows = await deletionRows();
    expect(rows.map((row) => row.name)).toEqual(NAMES);
    expect(rows[0]).toEqual({ ...existing!, ...DELETION_RETRY_POLICY });
  });

  test("another organization's row of the same name is neither used nor changed", async () => {
    await db
      .insert(eventSubscriptionTable)
      .values(handRegistered("runa-idp-user-deleted", ELSEWHERE));
    const before = await rowsOf(ELSEWHERE);

    await seedEventSubscriptions(db, PLATFORM, RECEIVERS);

    expect(await rowsOf(ELSEWHERE)).toEqual(before);
    expect((await deletionRows()).map((row) => row.name)).toEqual(NAMES);
  });

  test("without the products' settings, existing rows stay and none are created", async () => {
    await db
      .insert(eventSubscriptionTable)
      .values(handRegistered("runa-idp-org-deleted"));
    const before = await deletionRows();

    await seedEventSubscriptions(
      db,
      PLATFORM,
      RECEIVERS.map((receiver) => ({ ...receiver, secret: undefined })),
    );

    expect(await deletionRows()).toEqual(
      before.map((row) => ({ ...row, ...DELETION_RETRY_POLICY })),
    );
  });

  test("a deletion subscription is raised to the deletion retry policy, never lowered", async () => {
    const policies = {
      "default-user-deleted": {},
      "erasure-user-deleted": ERASURE_RETRY_POLICY,
      // retries for longer than the policy: hourly from the start
      "longer-org-deleted": {
        maxRetries: 29,
        initialBackoffMs: 3_600_000,
        backoffMultiplier: 1,
      },
    };
    await db.insert(eventSubscriptionTable).values([
      ...Object.entries(policies).map(([name, policy]) => ({
        ...handRegistered(name),
        ...policy,
      })),
      // the same products' other events keep theirs
      {
        ...handRegistered("other-event"),
        typePattern: "gatekeeper.member.removed",
      },
    ]);
    const before = await rowsOf(PLATFORM);

    expect(await raiseDeletionRetryPolicy(db, PLATFORM)).toBe(2);
    expect(await raiseDeletionRetryPolicy(db, PLATFORM)).toBe(0);

    expect(await rowsOf(PLATFORM)).toEqual(
      before.map((row) =>
        ["default-user-deleted", "erasure-user-deleted"].includes(row.name)
          ? { ...row, ...DELETION_RETRY_POLICY }
          : row,
      ),
    );
  });
});

afterAll(async () => {
  await pool.end();
});
