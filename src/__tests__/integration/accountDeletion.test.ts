/**
 * Deleting an account (`user.deleted`) against a real database: the account's
 * user row, memberships, grants, removal records, and personal workspace go;
 * what it made in a team workspace stays with that workspace, its creator
 * cleared by the schema's `set null`; a redelivery changes nothing.
 *
 * Needs Postgres with the migrations applied at `DATABASE_URL` (CI provides
 * one); skipped when none is reachable
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "lib/db/schema";
import { createMembershipStore } from "lib/idp/membershipStore";

const {
  eventSubscriptionTable,
  membershipRemovalTable,
  pluginTable,
  userOrganizationTable,
  userTable,
  workflowPermissionTable,
  workflowTable,
  workflowVersionTable,
} = schema;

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
    console.warn("DATABASE_URL not reachable, account deletion tests skipped");
    return false;
  } finally {
    await probe.end();
  }
})();

const pool = new Pool({ connectionString: DATABASE_URL, max: 8 });
const db = drizzle({ client: pool, schema, casing: "snake_case" });

afterAll(async () => {
  await pool.end();
});

const PERSONAL = `org-personal-${randomUUID()}`;
const TEAM = `org-team-${randomUUID()}`;
const ELSEWHERE = `org-elsewhere-${randomUUID()}`;

const alice = {
  id: randomUUID(),
  identityProviderId: randomUUID(),
  email: `alice-${randomUUID()}@example.test`,
  name: "Alice",
};
const bob = {
  id: randomUUID(),
  identityProviderId: randomUUID(),
  email: `bob-${randomUUID()}@example.test`,
  name: "Bob",
};

const ids = {
  personalWorkflow: randomUUID(),
  teamWorkflow: randomUUID(),
  teamPlugin: randomUUID(),
  personalSubscription: randomUUID(),
};

const definition = { steps: [{ id: "trigger", type: "trigger" }] };

const plugin = (id: string, organizationId: string, authorId: string) => ({
  id,
  organizationId,
  name: `plugin-${id.slice(0, 8)}`,
  version: "1.0.0",
  manifest: {},
  wasmUrl: "https://plugins.example.test/p.wasm",
  wasmHash: "0".repeat(64),
  authorId,
});

describe.skipIf(!databaseAvailable)("account deletion", () => {
  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "src/generated/drizzle" });

    await db.insert(userTable).values([alice, bob]);
    await db.insert(userOrganizationTable).values([
      {
        userId: alice.id,
        organizationId: PERSONAL,
        slug: "alice",
        type: "personal",
        role: "owner",
      },
      {
        userId: alice.id,
        organizationId: TEAM,
        slug: "team",
        type: "team",
        role: "member",
      },
      {
        userId: bob.id,
        organizationId: TEAM,
        slug: "team",
        type: "team",
        role: "owner",
      },
    ]);
    await db.insert(workflowTable).values([
      {
        id: ids.personalWorkflow,
        organizationId: PERSONAL,
        name: "Alice's own",
        definition,
        createdBy: alice.id,
      },
      {
        id: ids.teamWorkflow,
        organizationId: TEAM,
        name: "Team's",
        definition,
        createdBy: alice.id,
      },
    ]);
    await db.insert(workflowVersionTable).values({
      workflowId: ids.teamWorkflow,
      version: 1,
      definition,
      createdBy: alice.id,
    });
    await db.insert(workflowPermissionTable).values([
      {
        workflowId: ids.teamWorkflow,
        userId: alice.id,
        permission: "editor",
        grantedBy: bob.id,
      },
      {
        workflowId: ids.teamWorkflow,
        userId: bob.id,
        permission: "editor",
        grantedBy: alice.id,
      },
    ]);
    await db.insert(pluginTable).values(plugin(ids.teamPlugin, TEAM, alice.id));
    await db.insert(eventSubscriptionTable).values({
      id: ids.personalSubscription,
      organizationId: PERSONAL,
      name: `alice-hook-${randomUUID()}`,
      typePattern: "*",
      targetUrl: "https://hooks.example.test/alice",
      hmacSecret: "alice-secret",
    });
    await db.insert(membershipRemovalTable).values({
      userId: alice.id,
      organizationId: ELSEWHERE,
      removedAt: new Date().toISOString(),
    });
  });

  afterAll(async () => {
    if (databaseAvailable) {
      await db
        .delete(workflowTable)
        .where(inArray(workflowTable.organizationId, [PERSONAL, TEAM]));
      await db
        .delete(pluginTable)
        .where(inArray(pluginTable.organizationId, [PERSONAL, TEAM]));
      await db
        .delete(eventSubscriptionTable)
        .where(eq(eventSubscriptionTable.organizationId, PERSONAL));
      await db
        .delete(userTable)
        .where(inArray(userTable.id, [alice.id, bob.id]));
    }
  });

  test("deletes the account and its personal workspace, keeps team work detached", async () => {
    const store = createMembershipStore(db as never);

    expect(await store.deleteAccountData(alice.identityProviderId)).toBe(true);

    // the account and everything that was the person's own
    expect(
      await db.select().from(userTable).where(eq(userTable.id, alice.id)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(userOrganizationTable)
        .where(eq(userOrganizationTable.userId, alice.id)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(membershipRemovalTable)
        .where(eq(membershipRemovalTable.userId, alice.id)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(workflowTable)
        .where(eq(workflowTable.id, ids.personalWorkflow)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(eventSubscriptionTable)
        .where(eq(eventSubscriptionTable.id, ids.personalSubscription)),
    ).toEqual([]);

    // the team workspace keeps what Alice made there, with no creator
    const [teamWorkflow] = await db
      .select()
      .from(workflowTable)
      .where(eq(workflowTable.id, ids.teamWorkflow));
    expect(teamWorkflow?.createdBy).toBeNull();
    const versions = await db
      .select()
      .from(workflowVersionTable)
      .where(eq(workflowVersionTable.workflowId, ids.teamWorkflow));
    expect(versions.map((v) => v.createdBy)).toEqual([null]);
    const [teamPlugin] = await db
      .select()
      .from(pluginTable)
      .where(eq(pluginTable.id, ids.teamPlugin));
    expect(teamPlugin?.authorId).toBeNull();

    // Bob keeps his membership and his grant, which Alice gave
    const grants = await db
      .select()
      .from(workflowPermissionTable)
      .where(eq(workflowPermissionTable.workflowId, ids.teamWorkflow));
    expect(grants.map((g) => [g.userId, g.grantedBy])).toEqual([
      [bob.id, null],
    ]);
    expect(
      await db
        .select({ userId: userOrganizationTable.userId })
        .from(userOrganizationTable)
        .where(eq(userOrganizationTable.organizationId, TEAM)),
    ).toEqual([{ userId: bob.id }]);
  });

  test("a redelivery finds no account and changes nothing", async () => {
    const store = createMembershipStore(db as never);
    const snapshot = async () => ({
      users: await db
        .select()
        .from(userTable)
        .where(inArray(userTable.id, [alice.id, bob.id])),
      workflows: await db
        .select()
        .from(workflowTable)
        .where(inArray(workflowTable.organizationId, [PERSONAL, TEAM])),
      memberships: await db
        .select()
        .from(userOrganizationTable)
        .where(inArray(userOrganizationTable.organizationId, [PERSONAL, TEAM])),
    });

    const before = await snapshot();
    expect(await store.deleteAccountData(alice.identityProviderId)).toBe(false);
    expect(await snapshot()).toEqual(before);
  });
});

describe.skipIf(!databaseAvailable)(
  "a personal workspace's deletion and its owner's, in either order",
  () => {
    /** An account with a personal workspace holding a workflow */
    const seedAccount = async () => {
      const user = {
        id: randomUUID(),
        identityProviderId: randomUUID(),
        email: `carol-${randomUUID()}@example.test`,
        name: "Carol",
      };
      const organizationId = `org-personal-${randomUUID()}`;
      await db.insert(userTable).values(user);
      await db.insert(userOrganizationTable).values({
        userId: user.id,
        organizationId,
        slug: `carol-${user.id.slice(0, 8)}`,
        type: "personal",
        role: "owner",
      });
      await db.insert(workflowTable).values({
        organizationId,
        name: "Carol's own",
        definition,
        createdBy: user.id,
      });
      return { user, organizationId };
    };

    const remaining = async (userId: string, organizationId: string) => ({
      users: await db.select().from(userTable).where(eq(userTable.id, userId)),
      memberships: await db
        .select()
        .from(userOrganizationTable)
        .where(eq(userOrganizationTable.organizationId, organizationId)),
      workflows: await db
        .select()
        .from(workflowTable)
        .where(eq(workflowTable.organizationId, organizationId)),
    });

    const gone = { users: [], memberships: [], workflows: [] };

    test("account first, then the workspace, then both again", async () => {
      const store = createMembershipStore(db as never);
      const { user, organizationId } = await seedAccount();

      expect(await store.deleteAccountData(user.identityProviderId)).toBe(true);
      await store.deleteOrganizationData(organizationId);
      expect(await store.deleteAccountData(user.identityProviderId)).toBe(
        false,
      );
      await store.deleteOrganizationData(organizationId);

      expect(await remaining(user.id, organizationId)).toEqual(gone);
    });

    test("both at once, as Gatekeeper sends them, never deadlock", async () => {
      const store = createMembershipStore(db as never);
      const accounts = await Promise.all(
        Array.from({ length: 8 }, () => seedAccount()),
      );

      await Promise.all(
        accounts.flatMap(({ user, organizationId }) => [
          store.deleteAccountData(user.identityProviderId),
          store.deleteOrganizationData(organizationId),
        ]),
      );

      for (const { user, organizationId } of accounts) {
        expect(await remaining(user.id, organizationId)).toEqual(gone);
      }
    });

    test("workspace first, then the account, then both again", async () => {
      const store = createMembershipStore(db as never);
      const { user, organizationId } = await seedAccount();

      await store.deleteOrganizationData(organizationId);
      expect(await store.deleteAccountData(user.identityProviderId)).toBe(true);
      await store.deleteOrganizationData(organizationId);
      expect(await store.deleteAccountData(user.identityProviderId)).toBe(
        false,
      );

      expect(await remaining(user.id, organizationId)).toEqual(gone);
    });
  },
);
