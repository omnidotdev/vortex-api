/**
 * Deleting an account (`user.deleted`) against a real database: the account's
 * user row, memberships, grants, and removal records go; every workspace's
 * data stays, even where the mirrored membership says the workspace is the
 * account's personal one (it can be stale), and the platform workspace's
 * included. What the account made stays with its workspace, its creator
 * cleared by the schema's `set null`. A workspace's data goes only through
 * `organization.deleted`, with which `user.deleted` never deadlocks; a
 * redelivery changes nothing.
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

/** Alice's membership says personal and owner, as a stale mirror would */
const PERSONAL = `org-personal-${randomUUID()}`;
const PLATFORM = `org-platform-${randomUUID()}`;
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
  platformWorkflow: randomUUID(),
  platformSubscription: randomUUID(),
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
        organizationId: PLATFORM,
        slug: "platform",
        type: "personal",
        role: "owner",
      },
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
        id: ids.platformWorkflow,
        organizationId: PLATFORM,
        name: "Platform's",
        definition,
        createdBy: bob.id,
      },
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
      id: ids.platformSubscription,
      organizationId: PLATFORM,
      name: `platform-hook-${randomUUID()}`,
      typePattern: "*",
      targetUrl: "https://hooks.example.test/platform",
      hmacSecret: "platform-secret",
    });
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
        .where(
          inArray(workflowTable.organizationId, [PERSONAL, PLATFORM, TEAM]),
        );
      await db
        .delete(pluginTable)
        .where(inArray(pluginTable.organizationId, [PERSONAL, PLATFORM, TEAM]));
      await db
        .delete(eventSubscriptionTable)
        .where(
          inArray(eventSubscriptionTable.organizationId, [PERSONAL, PLATFORM]),
        );
      await db
        .delete(userTable)
        .where(inArray(userTable.id, [alice.id, bob.id]));
    }
  });

  test("deletes the account's own rows, keeps every workspace's data", async () => {
    const store = createMembershipStore(db as never);

    expect(await store.deleteAccountData(alice.identityProviderId)).toBe(true);

    // the account's own rows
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

    // a workspace the stale mirror calls personal keeps its data, detached
    const [personalWorkflow] = await db
      .select()
      .from(workflowTable)
      .where(eq(workflowTable.id, ids.personalWorkflow));
    expect(personalWorkflow?.createdBy).toBeNull();
    expect(
      await db
        .select({ id: eventSubscriptionTable.id })
        .from(eventSubscriptionTable)
        .where(eq(eventSubscriptionTable.organizationId, PERSONAL)),
    ).toEqual([{ id: ids.personalSubscription }]);

    // the platform workspace is untouched
    const [platformWorkflow] = await db
      .select()
      .from(workflowTable)
      .where(eq(workflowTable.id, ids.platformWorkflow));
    expect(platformWorkflow?.createdBy).toBe(bob.id);
    expect(
      await db
        .select({ id: eventSubscriptionTable.id })
        .from(eventSubscriptionTable)
        .where(eq(eventSubscriptionTable.organizationId, PLATFORM)),
    ).toEqual([{ id: ids.platformSubscription }]);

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
        .where(
          inArray(workflowTable.organizationId, [PERSONAL, PLATFORM, TEAM]),
        ),
      memberships: await db
        .select()
        .from(userOrganizationTable)
        .where(
          inArray(userOrganizationTable.organizationId, [
            PERSONAL,
            PLATFORM,
            TEAM,
          ]),
        ),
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

describe.skipIf(!databaseAvailable)(
  "account deletions alongside team workspace deletions",
  () => {
    test("members' deletions and their teams' deletions at once never deadlock", async () => {
      const store = createMembershipStore(db as never);
      const shared = `org-team-shared-${randomUUID()}`;
      const kept = `org-team-kept-${randomUUID()}`;
      const owner = {
        id: randomUUID(),
        identityProviderId: randomUUID(),
        email: `owner-${randomUUID()}@example.test`,
        name: "Owner",
      };
      await db.insert(userTable).values(owner);
      await db.insert(userOrganizationTable).values([
        {
          userId: owner.id,
          organizationId: shared,
          slug: "shared",
          type: "team",
          role: "owner",
        },
        {
          userId: owner.id,
          organizationId: kept,
          slug: "kept",
          type: "team",
          role: "owner",
        },
      ]);

      // Each member belongs to their own team, the shared team, and the kept
      // one, and made a workflow (with a version), a plugin, and a grant in
      // each, so their deletion cascades into every one of them
      const members = await Promise.all(
        Array.from({ length: 6 }, async () => {
          const user = {
            id: randomUUID(),
            identityProviderId: randomUUID(),
            email: `member-${randomUUID()}@example.test`,
            name: "Member",
          };
          const team = `org-team-${randomUUID()}`;
          await db.insert(userTable).values(user);
          for (const organizationId of [team, shared, kept]) {
            await db.insert(userOrganizationTable).values({
              userId: user.id,
              organizationId,
              slug: organizationId,
              type: "team",
              role: "member",
            });
            const workflowId = randomUUID();
            await db.insert(workflowTable).values({
              id: workflowId,
              organizationId,
              name: "Made by a member",
              definition,
              createdBy: user.id,
            });
            await db.insert(workflowVersionTable).values({
              workflowId,
              version: 1,
              definition,
              createdBy: user.id,
            });
            await db.insert(workflowPermissionTable).values({
              workflowId,
              userId: owner.id,
              permission: "editor",
              grantedBy: user.id,
            });
            await db
              .insert(pluginTable)
              .values(plugin(randomUUID(), organizationId, user.id));
          }
          return { user, team };
        }),
      );

      const outcomes = await Promise.allSettled([
        store.deleteOrganizationData(shared),
        ...members.flatMap(({ user, team }) => [
          store.deleteAccountData(user.identityProviderId),
          store.deleteOrganizationData(team),
        ]),
      ]);

      expect(
        outcomes.filter((o) => o.status === "rejected").map((o) => o.reason),
      ).toEqual([]);

      const memberIds = members.map((m) => m.user.id);
      const teams = [shared, ...members.map((m) => m.team)];
      expect(
        await db
          .select({ id: userTable.id })
          .from(userTable)
          .where(inArray(userTable.id, memberIds)),
      ).toEqual([]);
      expect(
        await db
          .select({ id: workflowTable.id })
          .from(workflowTable)
          .where(inArray(workflowTable.organizationId, teams)),
      ).toEqual([]);
      expect(
        await db
          .select({ id: userOrganizationTable.id })
          .from(userOrganizationTable)
          .where(inArray(userOrganizationTable.organizationId, teams)),
      ).toEqual([]);

      // the kept team keeps every workflow and plugin, detached, and the
      // owner's grants there
      const keptWorkflows = await db
        .select({ createdBy: workflowTable.createdBy })
        .from(workflowTable)
        .where(eq(workflowTable.organizationId, kept));
      expect(keptWorkflows).toHaveLength(members.length);
      expect(keptWorkflows.every((w) => w.createdBy === null)).toBe(true);
      const keptPlugins = await db
        .select({ authorId: pluginTable.authorId })
        .from(pluginTable)
        .where(eq(pluginTable.organizationId, kept));
      expect(keptPlugins).toHaveLength(members.length);
      expect(keptPlugins.every((p) => p.authorId === null)).toBe(true);
      expect(
        await db
          .select({ userId: userOrganizationTable.userId })
          .from(userOrganizationTable)
          .where(eq(userOrganizationTable.organizationId, kept)),
      ).toEqual([{ userId: owner.id }]);

      await store.deleteOrganizationData(kept);
      await db.delete(userTable).where(eq(userTable.id, owner.id));
    });
  },
);
