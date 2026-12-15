/**
 * IDP membership webhook scoping tests.
 *
 * Every membership event names one organization, so it must only touch that
 * organization: the mirrored `user_organization` row for that (user, org) pair
 * and the Warden tuples on that organization. These tests drive the handlers
 * through their injected store and Warden seams (no database, no Warden):
 *
 *  - a role change in one org must not rewrite the user's role in their other
 *    orgs (the old handler filtered on the user only, so a promotion in an org
 *    the user controls became a promotion everywhere they are a member)
 *  - a removal from one org must not drop the user's other memberships, and must
 *    revoke every role tuple the user could hold there, not just the stored one
 *  - an org deletion must revoke on the Gatekeeper user id Warden keys tuples
 *    on, never vortex's local uuid
 *  - a live Warden success supersedes older queued retries for the same tuples,
 *    and a failure is queued for retry
 */

import { describe, expect, it } from "bun:test";

import { drizzle } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";

import { createMembershipStore } from "lib/idp/membershipStore";
import {
  handleMemberRemoved,
  handleMemberRoleChanged,
  handleOrganizationDeleted,
} from "lib/idp/webhooks";

import type { SQL } from "drizzle-orm";
import type { MemberRole } from "lib/db/schema/userOrganization.table";
import type { MembershipStore } from "lib/idp/membershipStore";
import type { IdpWebhookDeps } from "lib/idp/webhooks";
import type { TupleOperation, WardenTuple } from "lib/warden/syncQueue";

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
    listMemberIdpIds: async (organizationId) =>
      state.rows
        .filter((r) => r.organizationId === organizationId)
        .map((r) => users.find((u) => u.id === r.userId)?.idpUserId)
        .filter((id): id is string => !!id),
    deleteOrganizationData: async (organizationId) => {
      state.deletedOrgs.push(organizationId);
      state.rows = state.rows.filter(
        (r) => r.organizationId !== organizationId,
      );
    },
  };

  return { store, state };
};

/** Warden and sync-queue fakes recording every op in order */
const fakeWarden = ({ failWrites = false } = {}) => {
  const ops: Array<{ op: string; tuples: WardenTuple[] }> = [];
  const queued: Array<{ operation: TupleOperation; tuples: WardenTuple[] }> =
    [];
  const superseded: WardenTuple[][] = [];

  const deps: Omit<IdpWebhookDeps, "store"> = {
    warden: {
      enabled: true,
      writeTuples: async (tuples) => {
        if (failWrites) throw new Error("Warden unreachable");
        ops.push({ op: "write", tuples });
      },
      deleteTuples: async (tuples) => {
        ops.push({ op: "delete", tuples });
      },
    },
    queue: {
      enqueue: async (operation, tuples) => {
        queued.push({ operation, tuples });
      },
      supersede: async (tuples) => {
        superseded.push(tuples);
      },
    },
  };

  return { deps, ops, queued, superseded };
};

const tupleStrings = (tuples: WardenTuple[]) =>
  tuples.map((t) => `${t.user}#${t.relation}@${t.object}`).sort();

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
    const warden = fakeWarden();

    await handleMemberRoleChanged(
      {
        eventType: "member.role_changed",
        organizationId: ORG_A,
        userId: alice.idpUserId,
        oldRole: "member",
        newRole: "admin",
        timestamp: new Date().toISOString(),
      },
      { store, ...warden.deps },
    );

    expect(state.rows).toEqual([
      { userId: alice.id, organizationId: ORG_A, role: "admin" },
      { userId: alice.id, organizationId: ORG_B, role: "member" },
    ]);

    // Every Warden op targets the event's org only
    const touched = warden.ops.flatMap((o) => o.tuples.map((t) => t.object));
    expect(new Set(touched)).toEqual(new Set([`organization:${ORG_A}`]));
  });

  it("revokes every other role on the org, then grants the new one", async () => {
    const { store } = fakeStore(
      [alice],
      [{ userId: alice.id, organizationId: ORG_A, role: "owner" }],
    );
    const warden = fakeWarden();

    await handleMemberRoleChanged(
      {
        eventType: "member.role_changed",
        organizationId: ORG_A,
        userId: alice.idpUserId,
        oldRole: "owner",
        newRole: "member",
        timestamp: new Date().toISOString(),
      },
      { store, ...warden.deps },
    );

    expect(warden.ops.map((o) => o.op)).toEqual(["delete", "write"]);
    expect(tupleStrings(warden.ops[0]?.tuples ?? [])).toEqual([
      "user:idp-alice#admin@organization:org-a",
      "user:idp-alice#owner@organization:org-a",
    ]);
    expect(tupleStrings(warden.ops[1]?.tuples ?? [])).toEqual([
      "user:idp-alice#member@organization:org-a",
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
    const warden = fakeWarden();

    await handleMemberRoleChanged(
      {
        eventType: "member.role_changed",
        organizationId: ORG_A,
        userId: bob.idpUserId,
        oldRole: "member",
        newRole: "owner",
        timestamp: new Date().toISOString(),
      },
      { store, ...warden.deps },
    );

    expect(state.rows).toEqual([
      { userId: alice.id, organizationId: ORG_A, role: "owner" },
      { userId: bob.id, organizationId: ORG_A, role: "owner" },
    ]);
    // only bob's tuples are touched: his other roles revoked, owner granted
    const touched = warden.ops.flatMap((o) => o.tuples.map((t) => t.user));
    expect(new Set(touched)).toEqual(new Set([`user:${bob.idpUserId}`]));
    expect(warden.ops.map((o) => o.op)).toEqual(["delete", "write"]);
    expect(tupleStrings(warden.ops[1]?.tuples ?? [])).toEqual([
      "user:idp-bob#owner@organization:org-a",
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
    const warden = fakeWarden();

    // a promotion made at 10:00, delivered after a 10:05 sync saw her demoted
    await handleMemberRoleChanged(
      roleChange("admin", "2026-12-15T10:00:00.000Z"),
      { store, ...warden.deps },
    );

    expect(state.rows[0]?.role).toBe("member");
    expect(warden.ops).toEqual([]);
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
    const warden = fakeWarden();

    await handleMemberRoleChanged(
      roleChange("admin", "2026-12-15T10:00:00.000Z"),
      { store, ...warden.deps },
    );
    // the older event, delivered late, then changes nothing
    await handleMemberRoleChanged(
      roleChange("owner", "2026-12-15T09:58:00.000Z"),
      { store, ...warden.deps },
    );

    expect(state.rows[0]).toMatchObject({
      role: "admin",
      syncedAt: "2026-12-15T10:00:00.000Z",
    });
    expect(warden.ops.map((o) => o.op)).toEqual(["delete", "write"]);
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
    const warden = fakeWarden();

    await handleMemberRemoved(
      {
        eventType: "member.removed",
        organizationId: ORG_A,
        userId: alice.idpUserId,
        timestamp: new Date().toISOString(),
      },
      { store, ...warden.deps },
    );

    expect(state.rows).toEqual([
      { userId: alice.id, organizationId: ORG_B, role: "admin" },
    ]);
    expect(state.grants).toEqual([
      { userId: alice.id, workflowOrganizationId: ORG_B },
    ]);
  });

  it("revokes every role tuple on the org, not just the stored role", async () => {
    const { store } = fakeStore(
      [alice],
      [{ userId: alice.id, organizationId: ORG_A, role: "member" }],
    );
    const warden = fakeWarden();

    await handleMemberRemoved(
      {
        eventType: "member.removed",
        organizationId: ORG_A,
        userId: alice.idpUserId,
        timestamp: new Date().toISOString(),
      },
      { store, ...warden.deps },
    );

    expect(warden.ops.map((o) => o.op)).toEqual(["delete"]);
    expect(tupleStrings(warden.ops[0]?.tuples ?? [])).toEqual([
      "user:idp-alice#admin@organization:org-a",
      "user:idp-alice#member@organization:org-a",
      "user:idp-alice#owner@organization:org-a",
    ]);
  });

  it("still revokes the Warden tuples when vortex never mirrored the user", async () => {
    const { store } = fakeStore([], []);
    const warden = fakeWarden();

    await handleMemberRemoved(
      {
        eventType: "member.removed",
        organizationId: ORG_A,
        userId: "idp-never-signed-in",
        timestamp: new Date().toISOString(),
      },
      { store, ...warden.deps },
    );

    expect(tupleStrings(warden.ops[0]?.tuples ?? [])).toEqual([
      "user:idp-never-signed-in#admin@organization:org-a",
      "user:idp-never-signed-in#member@organization:org-a",
      "user:idp-never-signed-in#owner@organization:org-a",
    ]);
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

  it("a removal older than the membership vortex holds keeps it, its grants, and its access", async () => {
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
    const warden = fakeWarden();

    await handleMemberRemoved(removal(removedAt), { store, ...warden.deps });

    expect(state.rows).toHaveLength(1);
    expect(state.grants).toHaveLength(1);
    expect(warden.ops).toEqual([]);
  });

  it("a removal newer than the membership drops it and revokes its access", async () => {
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
    const warden = fakeWarden();

    await handleMemberRemoved(removal(removedAt), { store, ...warden.deps });

    expect(state.rows).toEqual([]);
    expect(state.grants).toEqual([]);
    expect(warden.ops.map((o) => o.op)).toEqual(["delete"]);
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
      const warden = fakeWarden();

      await handleMemberRemoved(removal(timestamp), { store, ...warden.deps });

      expect(state.rows).toEqual([]);
      expect(warden.ops.map((o) => o.op)).toEqual(["delete"]);
    }
  });
});

describe("organization.deleted revokes on the Warden subject id", () => {
  it("revokes every member's role tuples keyed on the Gatekeeper user id", async () => {
    const { store, state } = fakeStore(
      [alice, bob],
      [
        { userId: alice.id, organizationId: ORG_A, role: "owner" },
        { userId: bob.id, organizationId: ORG_A, role: "member" },
        { userId: bob.id, organizationId: ORG_B, role: "member" },
      ],
    );
    const warden = fakeWarden();

    await handleOrganizationDeleted(
      {
        eventType: "organization.deleted",
        organizationId: ORG_A,
        deletedAt: new Date().toISOString(),
        timestamp: new Date().toISOString(),
      },
      { store, ...warden.deps },
    );

    expect(state.deletedOrgs).toEqual([ORG_A]);

    const revoked = tupleStrings(
      warden.ops.filter((o) => o.op === "delete").flatMap((o) => o.tuples),
    );
    expect(revoked).toEqual([
      "user:idp-alice#admin@organization:org-a",
      "user:idp-alice#member@organization:org-a",
      "user:idp-alice#owner@organization:org-a",
      "user:idp-bob#admin@organization:org-a",
      "user:idp-bob#member@organization:org-a",
      "user:idp-bob#owner@organization:org-a",
    ]);
    // Never the local uuid, which matches no Warden subject
    expect(revoked.some((t) => t.includes("local-"))).toBe(false);
  });
});

describe("Warden sync keeps the latest intent", () => {
  it("supersedes older queued retries for the tuples after a live success", async () => {
    const { store } = fakeStore(
      [alice],
      [{ userId: alice.id, organizationId: ORG_A, role: "member" }],
    );
    const warden = fakeWarden();

    await handleMemberRemoved(
      {
        eventType: "member.removed",
        organizationId: ORG_A,
        userId: alice.idpUserId,
        timestamp: new Date().toISOString(),
      },
      { store, ...warden.deps },
    );

    expect(warden.queued).toEqual([]);
    expect(tupleStrings(warden.superseded.flat())).toEqual([
      "user:idp-alice#admin@organization:org-a",
      "user:idp-alice#member@organization:org-a",
      "user:idp-alice#owner@organization:org-a",
    ]);
  });

  it("queues a failed op for retry instead of dropping it", async () => {
    const { store } = fakeStore(
      [alice],
      [{ userId: alice.id, organizationId: ORG_A, role: "member" }],
    );
    const warden = fakeWarden({ failWrites: true });

    await handleMemberRoleChanged(
      {
        eventType: "member.role_changed",
        organizationId: ORG_A,
        userId: alice.idpUserId,
        oldRole: "member",
        newRole: "admin",
        timestamp: new Date().toISOString(),
      },
      { store, ...warden.deps },
    );

    expect(warden.queued).toEqual([
      {
        operation: "write",
        tuples: [
          {
            user: "user:idp-alice",
            relation: "admin",
            object: "organization:org-a",
          },
        ],
      },
    ]);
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
  };

  return { db, statements, sets };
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

  it("removeMembership keeps a membership synced since, grants included", async () => {
    const { db, statements } = recordingDb({ existing: { id: "row-1" } });
    const store = createMembershipStore(db as never);

    const outcome = await store.removeMembership("local-alice", ORG_A, {
      syncedBefore: new Date("2026-12-15T10:00:00.000Z"),
    });

    expect(outcome).toBe("kept-newer");
    expect(statements.map((s) => s.table)).toEqual(["user_organization"]);
  });
});
