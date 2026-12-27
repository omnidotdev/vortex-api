/**
 * IDP membership webhook scoping tests.
 *
 * Every membership event names one organization, so it must only touch that
 * organization's mirrored `user_organization` row for that (user, org) pair.
 * These tests drive the handlers through their injected store (no database):
 *
 *  - a role change in one org must not rewrite the user's role in their other
 *    orgs (the old handler filtered on the user only, so a promotion in an org
 *    the user controls became a promotion everywhere they are a member)
 *  - a removal from one org must not drop the user's other memberships
 *  - the workspace role tuples in the shared Warden are Gatekeeper's: it
 *    grants and revokes them on every membership change and reconciles them
 *    every 15 minutes, so the handlers update only Vortex's own copy. When
 *    Vortex wrote them too, a late or replayed event rewrote access Gatekeeper
 *    had since changed, for every product reading the shared store
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";

import { createMembershipStore } from "lib/idp/membershipStore";
import {
  handleMemberRemoved,
  handleMemberRoleChanged,
  handleOrganizationDeleted,
  handleOrganizationUpdated,
  handleUserDeleted,
} from "lib/idp/webhooks";

import type { SQL } from "drizzle-orm";
import type { MemberRole } from "lib/db/schema/userOrganization.table";
import type { MembershipStore } from "lib/idp/membershipStore";

const ORG_A = "org-a";
const ORG_B = "org-b";

interface User {
  id: string;
  idpUserId: string;
}

interface Row {
  userId: string;
  organizationId: string;
  role: MemberRole;
  /** When the row was last synced from Gatekeeper (ISO), if the test cares */
  syncedAt?: string;
}

interface Grant {
  userId: string;
  workflowOrganizationId: string;
}

/**
 * In-memory membership store with the same semantics as the drizzle store, so
 * a handler test reads as the table would after the event
 */
const fakeStore = (users: User[], rows: Row[], grants: Grant[] = []) => {
  const state = {
    rows: [...rows],
    grants: [...grants],
    deletedOrgs: [] as string[],
    renamed: [] as Array<{
      organizationId: string;
      name?: string | null;
      slug: string;
    }>,
  };

  const store: MembershipStore = {
    findUserIdByIdpId: async (idpUserId) =>
      users.find((u) => u.idpUserId === idpUserId)?.id ?? null,
    setRole: async (userId, organizationId, role, options = {}) => {
      const row = state.rows.find(
        (r) => r.userId === userId && r.organizationId === organizationId,
      );
      if (!row) return "absent";
      if (options.at && row.syncedAt && new Date(row.syncedAt) >= options.at) {
        return "kept-newer";
      }
      row.role = role;
      // only rows a test gave a sync time track it
      if (row.syncedAt !== undefined) {
        row.syncedAt = (options.at ?? new Date()).toISOString();
      }
      return "applied";
    },
    removeMembership: async (userId, organizationId, options = {}) => {
      const row = state.rows.find(
        (r) => r.userId === userId && r.organizationId === organizationId,
      );
      if (
        row &&
        options.syncedBefore &&
        row.syncedAt &&
        new Date(row.syncedAt) >= options.syncedBefore
      ) {
        return "kept-newer";
      }
      state.rows = state.rows.filter((r) => r !== row);
      state.grants = state.grants.filter(
        (g) =>
          !(g.userId === userId && g.workflowOrganizationId === organizationId),
      );
      return row ? "applied" : "absent";
    },
    renameOrganization: async (organizationId, identity) => {
      state.renamed.push({ organizationId, ...identity });
      return state.rows.filter((r) => r.organizationId === organizationId)
        .length;
    },
    deleteOrganizationData: async (organizationId) => {
      state.deletedOrgs.push(organizationId);
      state.rows = state.rows.filter(
        (r) => r.organizationId !== organizationId,
      );
    },
    deleteAccountData: async (idpUserId) => {
      const user = users.find((u) => u.idpUserId === idpUserId);
      if (!user) return false;
      users.splice(users.indexOf(user), 1);
      state.rows = state.rows.filter((r) => r.userId !== user.id);
      state.grants = state.grants.filter((g) => g.userId !== user.id);
      return true;
    },
  };

  return { store, state };
};

const alice: User = { id: "local-alice", idpUserId: "idp-alice" };
const bob: User = { id: "local-bob", idpUserId: "idp-bob" };

describe("member.role_changed is scoped to the event's organization", () => {
  it("promoting a user in one org leaves their role in other orgs untouched", async () => {
    const { store, state } = fakeStore(
      [alice],
      [
        { userId: alice.id, organizationId: ORG_A, role: "member" },
        { userId: alice.id, organizationId: ORG_B, role: "member" },
      ],
    );

    await handleMemberRoleChanged(
      {
        eventType: "member.role_changed",
        organizationId: ORG_A,
        userId: alice.idpUserId,
        oldRole: "member",
        newRole: "admin",
        timestamp: new Date().toISOString(),
      },
      { store },
    );

    expect(state.rows).toEqual([
      { userId: alice.id, organizationId: ORG_A, role: "admin" },
      { userId: alice.id, organizationId: ORG_B, role: "member" },
    ]);
  });

  it("updates only Vortex's copy, leaving the role tuples to Gatekeeper", async () => {
    const { store, state } = fakeStore(
      [alice],
      [{ userId: alice.id, organizationId: ORG_A, role: "owner" }],
    );

    await handleMemberRoleChanged(
      {
        eventType: "member.role_changed",
        organizationId: ORG_A,
        userId: alice.idpUserId,
        oldRole: "owner",
        newRole: "member",
        timestamp: new Date().toISOString(),
      },
      { store },
    );

    expect(state.rows).toEqual([
      { userId: alice.id, organizationId: ORG_A, role: "member" },
    ]);
  });
});

describe("member.role_changed grants without taking ownership from anyone", () => {
  it("promoting a co-owner leaves the existing owner's role and access alone", async () => {
    const { store, state } = fakeStore(
      [alice, bob],
      [
        { userId: alice.id, organizationId: ORG_A, role: "owner" },
        { userId: bob.id, organizationId: ORG_A, role: "member" },
      ],
    );

    await handleMemberRoleChanged(
      {
        eventType: "member.role_changed",
        organizationId: ORG_A,
        userId: bob.idpUserId,
        oldRole: "member",
        newRole: "owner",
        timestamp: new Date().toISOString(),
      },
      { store },
    );

    expect(state.rows).toEqual([
      { userId: alice.id, organizationId: ORG_A, role: "owner" },
      { userId: bob.id, organizationId: ORG_A, role: "owner" },
    ]);
  });
});

describe("member.role_changed applies events in the order they happened", () => {
  const roleChange = (newRole: MemberRole, timestamp: string) =>
    ({
      eventType: "member.role_changed",
      organizationId: ORG_A,
      userId: alice.idpUserId,
      oldRole: "member",
      newRole,
      timestamp,
    }) as const;

  it("an event older than the membership vortex holds changes nothing", async () => {
    const { store, state } = fakeStore(
      [alice],
      [
        {
          userId: alice.id,
          organizationId: ORG_A,
          role: "member",
          syncedAt: "2026-12-15T10:05:00.000Z",
        },
      ],
    );

    // a promotion made at 10:00, delivered after a 10:05 sync saw her demoted
    await handleMemberRoleChanged(
      roleChange("admin", "2026-12-15T10:00:00.000Z"),
      { store },
    );

    expect(state.rows[0]).toMatchObject({
      role: "member",
      syncedAt: "2026-12-15T10:05:00.000Z",
    });
  });

  it("a newer event applies and stamps the membership with its own time", async () => {
    const { store, state } = fakeStore(
      [alice],
      [
        {
          userId: alice.id,
          organizationId: ORG_A,
          role: "member",
          syncedAt: "2026-12-15T09:55:00.000Z",
        },
      ],
    );

    await handleMemberRoleChanged(
      roleChange("admin", "2026-12-15T10:00:00.000Z"),
      { store },
    );
    // the older event, delivered late, then changes nothing
    await handleMemberRoleChanged(
      roleChange("owner", "2026-12-15T09:58:00.000Z"),
      { store },
    );

    expect(state.rows[0]).toMatchObject({
      role: "admin",
      syncedAt: "2026-12-15T10:00:00.000Z",
    });
  });
});

describe("member.removed is scoped to the event's organization", () => {
  it("drops only that org's membership and per-workflow grants", async () => {
    const { store, state } = fakeStore(
      [alice],
      [
        { userId: alice.id, organizationId: ORG_A, role: "member" },
        { userId: alice.id, organizationId: ORG_B, role: "admin" },
      ],
      [
        { userId: alice.id, workflowOrganizationId: ORG_A },
        { userId: alice.id, workflowOrganizationId: ORG_B },
      ],
    );

    await handleMemberRemoved(
      {
        eventType: "member.removed",
        organizationId: ORG_A,
        userId: alice.idpUserId,
        timestamp: new Date().toISOString(),
      },
      { store },
    );

    expect(state.rows).toEqual([
      { userId: alice.id, organizationId: ORG_B, role: "admin" },
    ]);
    expect(state.grants).toEqual([
      { userId: alice.id, workflowOrganizationId: ORG_B },
    ]);
  });

  it("a user Vortex never mirrored changes nothing", async () => {
    const { store, state } = fakeStore(
      [alice],
      [{ userId: alice.id, organizationId: ORG_A, role: "member" }],
    );

    await handleMemberRemoved(
      {
        eventType: "member.removed",
        organizationId: ORG_A,
        userId: "idp-never-signed-in",
        timestamp: new Date().toISOString(),
      },
      { store },
    );

    expect(state.rows).toHaveLength(1);
  });
});

describe("member.removed never undoes a membership re-confirmed after it", () => {
  const removedAt = "2026-12-15T10:00:00.000Z";
  const removal = (timestamp: string) =>
    ({
      eventType: "member.removed",
      organizationId: ORG_A,
      userId: alice.idpUserId,
      timestamp,
    }) as const;

  it("a removal older than the membership vortex holds keeps it and its grants", async () => {
    // alice signed in (or rejoined and was synced) after the removal
    const { store, state } = fakeStore(
      [alice],
      [
        {
          userId: alice.id,
          organizationId: ORG_A,
          role: "member",
          syncedAt: "2026-12-15T10:05:00.000Z",
        },
      ],
      [{ userId: alice.id, workflowOrganizationId: ORG_A }],
    );

    await handleMemberRemoved(removal(removedAt), { store });

    expect(state.rows).toHaveLength(1);
    expect(state.grants).toHaveLength(1);
  });

  it("a removal newer than the membership drops it and its grants", async () => {
    const { store, state } = fakeStore(
      [alice],
      [
        {
          userId: alice.id,
          organizationId: ORG_A,
          role: "member",
          syncedAt: "2026-12-15T09:55:00.000Z",
        },
      ],
      [{ userId: alice.id, workflowOrganizationId: ORG_A }],
    );

    await handleMemberRemoved(removal(removedAt), { store });

    expect(state.rows).toEqual([]);
    expect(state.grants).toEqual([]);
  });

  it("an event without a usable timestamp removes whatever is there", async () => {
    for (const timestamp of ["", "not a date"]) {
      const { store, state } = fakeStore(
        [alice],
        [
          {
            userId: alice.id,
            organizationId: ORG_A,
            role: "member",
            syncedAt: "2026-12-15T10:05:00.000Z",
          },
        ],
      );

      await handleMemberRemoved(removal(timestamp), { store });

      expect(state.rows).toEqual([]);
    }
  });
});

describe("organization.deleted clears Vortex's own data only", () => {
  it("drops the organization's memberships, leaving other organizations alone", async () => {
    const { store, state } = fakeStore(
      [alice, bob],
      [
        { userId: alice.id, organizationId: ORG_A, role: "owner" },
        { userId: bob.id, organizationId: ORG_A, role: "member" },
        { userId: bob.id, organizationId: ORG_B, role: "member" },
      ],
    );

    await handleOrganizationDeleted(
      {
        eventType: "organization.deleted",
        organizationId: ORG_A,
        deletedAt: new Date().toISOString(),
        timestamp: new Date().toISOString(),
      },
      { store },
    );

    expect(state.deletedOrgs).toEqual([ORG_A]);
    expect(state.rows).toEqual([
      { userId: bob.id, organizationId: ORG_B, role: "member" },
    ]);
  });
});

describe("user.deleted deletes the account's Vortex data", () => {
  const deletion = (userId: string) => ({
    eventType: "user.deleted" as const,
    userId,
    timestamp: new Date().toISOString(),
  });

  it("drops the account's memberships and grants, leaving other members alone", async () => {
    const { store, state } = fakeStore(
      [{ ...alice }, { ...bob }],
      [
        { userId: alice.id, organizationId: ORG_A, role: "owner" },
        { userId: bob.id, organizationId: ORG_A, role: "member" },
      ],
      [
        { userId: alice.id, workflowOrganizationId: ORG_A },
        { userId: bob.id, workflowOrganizationId: ORG_A },
      ],
    );

    await handleUserDeleted(deletion(alice.idpUserId), { store });

    expect(state.rows).toEqual([
      { userId: bob.id, organizationId: ORG_A, role: "member" },
    ]);
    expect(state.grants).toEqual([
      { userId: bob.id, workflowOrganizationId: ORG_A },
    ]);
    expect(await store.findUserIdByIdpId(alice.idpUserId)).toBeNull();
  });

  it("a redelivery finds no account and changes nothing", async () => {
    const { store, state } = fakeStore(
      [{ ...alice }, { ...bob }],
      [{ userId: bob.id, organizationId: ORG_A, role: "member" }],
    );

    await handleUserDeleted(deletion(alice.idpUserId), { store });
    const after = structuredClone(state);
    await handleUserDeleted(deletion(alice.idpUserId), { store });

    expect(state).toEqual(after);
  });

  it("a failed deletion throws, so the delivery is retried", async () => {
    const { store } = fakeStore([{ ...alice }], []);
    store.deleteAccountData = async () => {
      throw new Error("db down");
    };

    await expect(
      handleUserDeleted(deletion(alice.idpUserId), { store }),
    ).rejects.toThrow("db down");
  });
});

describe("organization.updated refreshes the workspace's name and slug only", () => {
  it("renames the workspace on its memberships through the store", async () => {
    const { store, state } = fakeStore([alice], []);

    await handleOrganizationUpdated(
      {
        eventType: "organization.updated",
        organizationId: ORG_A,
        name: "Acme",
        slug: "acme",
      } as never,
      { store },
    );

    expect(state.renamed).toEqual([
      { organizationId: ORG_A, name: "Acme", slug: "acme" },
    ]);
  });

  it("never restamps when the memberships were confirmed", async () => {
    // syncedAt orders removals and bounds the claims fallback; a rename
    // confirms no membership
    const { db, sets, statements } = recordingDb();
    const store = createMembershipStore(db as never);

    await store.renameOrganization(ORG_A, { name: "Acme", slug: "acme" });

    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ name: "Acme", slug: "acme" });
    expect(sets[0]).not.toHaveProperty("syncedAt");
    expect(sets[0]).toHaveProperty("updatedAt");
    expect(statements[0]?.table).toBe("user_organization");
    expect(statements[0]?.params).toEqual([ORG_A]);
  });
});

describe("workspace role tuples are Gatekeeper's", () => {
  const source = (relativePath: string) =>
    readFileSync(join(import.meta.dirname, "..", "..", relativePath), "utf-8");

  it("the IdP handlers never write or delete a Warden tuple", () => {
    const handlers = source("lib/idp/webhooks.ts");

    expect(handlers).not.toContain("lib/warden");
    expect(handlers).not.toContain("writeTuples");
    expect(handlers).not.toContain("deleteTuples");
  });

  it("the authz reconcile route reports drift and changes nothing", () => {
    const route = source("routes/authz.ts");

    expect(route).not.toContain("writeTuples");
    expect(route).not.toContain("deleteTuples");
  });
});

/**
 * Drizzle query recorder: captures each statement's WHERE clause and renders it
 * to SQL text and params, so the scoping of the real store is asserted without
 * a database. Subqueries are built (never run) by a connectionless drizzle
 */
const recordingDb = ({ existing }: { existing?: { id: string } } = {}) => {
  const dialect = new PgDialect({ casing: "snake_case" });
  const builder = drizzle.mock({ casing: "snake_case" });
  const statements: Array<{
    kind: string;
    table: string;
    sql: string;
    params: unknown[];
  }> = [];

  const sets: Record<string, unknown>[] = [];
  const inserts: Array<{
    table: string;
    values: Record<string, unknown>;
    set?: Record<string, unknown>;
  }> = [];

  const tableName = (table: unknown) =>
    (table as Record<symbol, string>)[Symbol.for("drizzle:Name")] ?? "?";

  const capture = (kind: string, table: unknown) => (where: SQL) => {
    const rendered = dialect.sqlToQuery(where);
    statements.push({
      kind,
      table: tableName(table),
      sql: rendered.sql,
      params: rendered.params,
    });
    // nothing matches, so `.returning()` answers no rows either
    const result = Promise.resolve([]);
    return Object.assign(result, { returning: () => result });
  };

  const db = {
    query: {
      userOrganizationTable: { findFirst: async () => existing },
    },
    select: builder.select.bind(builder),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => {
        sets.push(values);
        return { where: capture("update", table) };
      },
    }),
    delete: (table: unknown) => ({ where: capture("delete", table) }),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoUpdate: async ({
          set,
        }: {
          set: Record<string, unknown>;
        }) => {
          inserts.push({ table: tableName(table), values, set });
        },
      }),
    }),
  };

  return { db, statements, sets, inserts };
};

describe("drizzle membership store scoping", () => {
  it("setRole with an event time updates only a membership synced before it, and stamps that time", async () => {
    const { db, statements, sets } = recordingDb({ existing: { id: "row-1" } });
    const store = createMembershipStore(db as never);
    const at = new Date("2026-12-15T10:00:00.000Z");

    const outcome = await store.setRole("local-alice", ORG_A, "admin", { at });

    expect(sets).toEqual([{ role: "admin", syncedAt: at.toISOString() }]);
    const [update] = statements;
    expect(update?.kind).toBe("update");
    expect(update?.sql).toContain('"synced_at" <');
    expect(update?.params).toEqual(expect.arrayContaining([at.toISOString()]));
    expect(outcome).toBe("kept-newer");
  });

  it("setRole filters on both the user and the organization", async () => {
    const { db, statements } = recordingDb();
    const store = createMembershipStore(db as never);

    await store.setRole("local-alice", ORG_A, "admin");

    const [update] = statements;
    expect(update?.kind).toBe("update");
    expect(update?.table).toBe("user_organization");
    expect(update?.sql).toContain('"user_id"');
    expect(update?.sql).toContain('"organization_id"');
    expect(update?.params).toEqual(
      expect.arrayContaining(["local-alice", ORG_A]),
    );
  });

  it("removeMembership deletes only that org's membership and grants", async () => {
    const { db, statements } = recordingDb();
    const store = createMembershipStore(db as never);

    await store.removeMembership("local-alice", ORG_A);

    const membership = statements.find((s) => s.table === "user_organization");
    expect(membership?.kind).toBe("delete");
    expect(membership?.sql).toContain('"user_id"');
    expect(membership?.sql).toContain('"organization_id"');
    expect(membership?.params).toEqual(
      expect.arrayContaining(["local-alice", ORG_A]),
    );

    const grants = statements.find((s) => s.table === "workflow_permission");
    expect(grants?.kind).toBe("delete");
    expect(grants?.sql).toContain('"user_id"');
    expect(grants?.sql).toContain('"organization_id"');
    expect(grants?.params).toEqual(
      expect.arrayContaining(["local-alice", ORG_A]),
    );
  });

  it("removeMembership with syncedBefore deletes only a membership synced before it", async () => {
    const { db, statements } = recordingDb();
    const store = createMembershipStore(db as never);
    const before = new Date("2026-12-15T10:00:00.000Z");

    const outcome = await store.removeMembership("local-alice", ORG_A, {
      syncedBefore: before,
    });

    const [membership] = statements;
    expect(membership?.table).toBe("user_organization");
    expect(membership?.sql).toContain('"synced_at" <');
    expect(membership?.params).toEqual(
      expect.arrayContaining([before.toISOString()]),
    );
    expect(outcome).toBe("absent");
  });

  it("removeMembership records when the membership ended, for claims cached before it", async () => {
    const { db, inserts, statements } = recordingDb();
    const store = createMembershipStore(db as never);
    const at = new Date("2026-12-15T10:00:00.000Z");

    await store.removeMembership("local-alice", ORG_A, { syncedBefore: at });

    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({
      table: "membership_removal",
      values: {
        userId: "local-alice",
        organizationId: ORG_A,
        removedAt: at.toISOString(),
      },
    });
    // a redelivered older removal never moves the record back
    expect(Object.keys(inserts[0]?.set ?? {})).toEqual(["removedAt"]);
    // records older than any cached claims are pruned
    const prune = statements.find(
      (s) => s.table === "membership_removal" && s.kind === "delete",
    );
    expect(prune?.sql).toContain('"removed_at" <');
  });

  it("removeMembership keeps a membership synced since, grants included", async () => {
    const { db, statements, inserts } = recordingDb({
      existing: { id: "row-1" },
    });
    const store = createMembershipStore(db as never);

    const outcome = await store.removeMembership("local-alice", ORG_A, {
      syncedBefore: new Date("2026-12-15T10:00:00.000Z"),
    });

    expect(outcome).toBe("kept-newer");
    expect(statements.map((s) => s.table)).toEqual(["user_organization"]);
    expect(inserts).toEqual([]);
  });
});

/**
 * Records the statements a transaction runs, in order: which table each
 * selects (and whether it locks it) or deletes from. Selects of the user's
 * memberships answer one workspace the mirror calls their personal one
 */
const recordingTx = () => {
  const tableName = (table: unknown) =>
    (table as Record<symbol, string>)[Symbol.for("drizzle:Name")] ?? "?";
  const steps: string[] = [];

  const selectChain = (table: unknown) => {
    const rows =
      tableName(table) === "user_organization"
        ? [{ organizationId: ORG_A }]
        : tableName(table) === "user"
          ? [{ id: "local-alice" }]
          : [];
    const chain = {
      where: () => chain,
      innerJoin: () => chain,
      union: () => chain,
      orderBy: () => chain,
      for: (strength: string) => {
        steps.push(`lock ${tableName(table)} ${strength}`);
        return Promise.resolve([]);
      },
      // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable
      then: (resolve: (rows: unknown[]) => unknown) => {
        steps.push(`select ${tableName(table)}`);
        return Promise.resolve(rows).then(resolve);
      },
    };
    return chain;
  };

  const tx = {
    // the identity lock, then the deletion record (see recordDeletedIdentity)
    execute: async () => {
      steps.push("lock identity");
      return { rows: [{ isolation: "read committed" }] };
    },
    insert: (table: unknown) => ({
      values: () => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            steps.push(`insert ${tableName(table)}`);
            return [];
          },
        }),
      }),
    }),
    select: () => ({ from: selectChain }),
    delete: (table: unknown) => ({
      where: () => {
        steps.push(`delete ${tableName(table)}`);
        const done = Promise.resolve([{ id: "x" }]);
        return Object.assign(done, { returning: () => done });
      },
    }),
  };
  const db = {
    transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  };

  return { db, steps };
};

describe("account and workspace deletion lock in one order", () => {
  const LOCKS = [
    "lock workflow update",
    "lock user_organization update",
    "lock plugin update",
  ];

  it("organization.deleted locks workflows, then memberships, then plugins, before deleting", async () => {
    const { db, steps } = recordingTx();

    await createMembershipStore(db as never).deleteOrganizationData(ORG_A);

    expect(steps.slice(0, LOCKS.length)).toEqual(LOCKS);
    expect(
      steps.slice(LOCKS.length).every((step) => step.startsWith("delete ")),
    ).toBe(true);
  });

  it("user.deleted takes the same locks, in the same order, before deleting", async () => {
    const { db, steps } = recordingTx();

    await createMembershipStore(db as never).deleteAccountData("idp-alice");

    const firstDelete = steps.findIndex((step) => step.startsWith("delete "));
    // the account's own lock and its record come before any row lock
    expect(steps.slice(0, 2)).toEqual([
      "lock identity",
      "insert deleted_identity",
    ]);
    expect(steps.filter((step) => step.startsWith("lock ")).slice(1)).toEqual(
      LOCKS,
    );
    expect(steps.indexOf(LOCKS.at(-1) ?? "")).toBeLessThan(firstDelete);
    expect(steps.at(-1)).toBe("delete user");
  });

  it("user.deleted deletes no workspace's data, even one the mirror calls personal and owned", async () => {
    const { db, steps } = recordingTx();

    await createMembershipStore(db as never).deleteAccountData("idp-alice");

    expect(steps.filter((step) => step.startsWith("delete "))).toEqual([
      "delete membership_removal",
      "delete user",
    ]);
  });
});
