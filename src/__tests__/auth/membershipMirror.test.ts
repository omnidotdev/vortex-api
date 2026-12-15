/**
 * Live membership resolution tests.
 *
 * A signed-in request may act only in the workspaces Gatekeeper's live claims
 * list. Vortex's copy of memberships (`user_organization`) is written back from
 * those claims and pruned of every workspace they no longer list, and it only
 * stands in when the claims are absent, then only through rows confirmed within
 * the freshness bound. Before, the copy was read with no bound at all, so a
 * removal that never reached Vortex kept its access indefinitely.
 *
 * The database is a recording fake: inserts and conflict updates are captured
 * as values, and WHERE clauses are rendered to SQL with drizzle's dialect
 */

import { describe, expect, it } from "bun:test";

import { PgDialect } from "drizzle-orm/pg-core";

import {
  MEMBERSHIP_FRESHNESS_MS,
  resolveMemberships,
} from "lib/auth/membershipMirror";

import type { SQL } from "drizzle-orm";

const USER = "local-alice";
const NOW = Date.parse("2026-12-15T12:00:00.000Z");

const tableName = (table: unknown) =>
  (table as Record<symbol, string>)[Symbol.for("drizzle:Name")] ?? "?";

/**
 * `copy` answers a read of the membership copy, `removed` a read of the
 * removal records (the workspaces whose removal is newer than the claims)
 */
const recordingDb = (copy: string[] = [], removed: string[] = []) => {
  const dialect = new PgDialect({ casing: "snake_case" });
  const upserts: Array<{
    values: unknown;
    set: unknown;
    setWhere?: { sql: string; params: unknown[] };
  }> = [];
  const statements: Array<{ kind: string; sql: string; params: unknown[] }> =
    [];

  const render = (kind: string, where: SQL) => {
    const { sql, params } = dialect.sqlToQuery(where);
    statements.push({ kind, sql, params });
  };

  const db = {
    insert: () => ({
      values: (values: unknown) => ({
        onConflictDoUpdate: async ({
          set,
          setWhere,
        }: {
          set: unknown;
          setWhere?: SQL;
        }) => {
          upserts.push({
            values,
            set,
            setWhere: setWhere && dialect.sqlToQuery(setWhere),
          });
        },
      }),
    }),
    delete: () => ({
      where: async (where: SQL) => render("delete", where),
    }),
    select: () => ({
      from: (table: unknown) => ({
        where: async (where: SQL) => {
          if (tableName(table) === "membership_removal") {
            render("removals", where);
            return removed.map((organizationId) => ({ organizationId }));
          }
          render("select", where);
          return copy.map((organizationId) => ({ organizationId }));
        },
      }),
    }),
  };

  return { db: db as never, upserts, statements };
};

describe("resolveMemberships with the organizations claim", () => {
  it("authorizes the claimed workspaces, writes them back fresh, and prunes the rest", async () => {
    const { db, upserts, statements } = recordingDb(["org-gone"]);

    const result = await resolveMemberships(
      db,
      USER,
      [
        { id: "org-a", slug: "a", name: "A", type: "team", roles: ["admin"] },
        { id: "org-p", slug: "p", type: "personal", roles: ["owner"] },
        // malformed entries grant nothing
        null,
        { slug: "no-id" },
      ],
      { now: NOW },
    );

    expect(result).toEqual({
      organizationIds: ["org-a", "org-p"],
      fromClaims: true,
    });

    const syncedAt = new Date(NOW).toISOString();
    expect(upserts.map((u) => u.values)).toEqual([
      {
        userId: USER,
        organizationId: "org-a",
        slug: "a",
        name: "A",
        type: "team",
        role: "admin",
        syncedAt,
      },
      {
        userId: USER,
        organizationId: "org-p",
        slug: "p",
        name: undefined,
        type: "personal",
        role: "owner",
        syncedAt,
      },
    ]);
    expect(upserts[0]?.set).toMatchObject({ role: "admin", syncedAt });

    // the copy itself never decides when the claim is present
    expect(statements.map((s) => s.kind)).toEqual(["removals", "delete"]);
    const [removals, prune] = statements;
    expect(removals?.sql).toContain('"removed_at" > $4');
    expect(removals?.params).toEqual([USER, "org-a", "org-p", syncedAt]);
    expect(prune?.sql).toContain('"user_id" = $1');
    expect(prune?.sql).toContain('"organization_id" not in ($2, $3)');
    expect(prune?.params).toEqual([USER, "org-a", "org-p", syncedAt]);
  });

  it("stamps the copy with when the claims were checked, not when they are written back", async () => {
    // claims Gatekeeper answered 25 seconds ago, served from the claims cache
    const checkedAt = NOW - 25_000;
    const { db, upserts, statements } = recordingDb();

    await resolveMemberships(
      db,
      USER,
      [{ id: "org-a", slug: "a", type: "team", roles: ["member"] }],
      { now: NOW, claimsCheckedAt: checkedAt },
    );

    const stamp = new Date(checkedAt).toISOString();
    expect(upserts[0]?.values).toMatchObject({ syncedAt: stamp });
    expect(upserts[0]?.set).toMatchObject({ syncedAt: stamp });

    // a membership event applied since (a removal then a rejoin, a role
    // change) is newer than the claims, so they neither overwrite nor prune it
    expect(upserts[0]?.setWhere?.sql).toContain('"synced_at" is null');
    expect(upserts[0]?.setWhere?.sql).toContain('"synced_at" < $1');
    expect(upserts[0]?.setWhere?.params).toEqual([stamp]);

    const prune = statements.find((s) => s.kind === "delete");
    expect(prune?.sql).toContain('"synced_at" < $3');
    expect(prune?.params).toEqual([USER, "org-a", stamp]);
  });

  it("an empty claim drops every copied membership and authorizes none", async () => {
    const { db, upserts, statements } = recordingDb(["org-gone"]);

    const result = await resolveMemberships(db, USER, [], { now: NOW });

    expect(result).toEqual({ organizationIds: [], fromClaims: true });
    expect(upserts).toEqual([]);
    expect(statements).toHaveLength(1);
    expect(statements[0]?.kind).toBe("delete");
    expect(statements[0]?.sql).toContain('"user_organization"."user_id" = $1');
    expect(statements[0]?.params).toEqual([USER, new Date(NOW).toISOString()]);
  });
});

describe("resolveMemberships against a removal newer than the claims", () => {
  it("neither writes back nor authorizes a workspace removed after the claims were checked", async () => {
    // cached claims checked before the member was removed still list org-a
    const { db, upserts } = recordingDb([], ["org-a"]);

    const result = await resolveMemberships(
      db,
      USER,
      [
        { id: "org-a", slug: "a", type: "team", roles: ["member"] },
        { id: "org-b", slug: "b", type: "team", roles: ["member"] },
      ],
      { now: NOW, claimsCheckedAt: NOW - 20_000 },
    );

    expect(result).toEqual({ organizationIds: ["org-b"], fromClaims: true });
    expect(
      upserts.map(
        (u) => (u.values as { organizationId: string }).organizationId,
      ),
    ).toEqual(["org-b"]);
  });
});

describe("resolveMemberships without the organizations claim", () => {
  it("counts only copied rows confirmed within the freshness bound, and writes nothing", async () => {
    const { db, upserts, statements } = recordingDb(["org-a"]);

    const result = await resolveMemberships(db, USER, undefined, { now: NOW });

    expect(result).toEqual({ organizationIds: ["org-a"], fromClaims: false });
    expect(upserts).toEqual([]);

    const [read] = statements;
    expect(statements).toHaveLength(1);
    expect(read?.kind).toBe("select");
    expect(read?.sql).toContain('"user_id" = $1');
    expect(read?.sql).toContain('"synced_at" >= $2');
    expect(read?.params).toEqual([
      USER,
      new Date(NOW - MEMBERSHIP_FRESHNESS_MS).toISOString(),
    ]);
  });

  it("a claim that is not a list is treated as absent", async () => {
    const { db, statements } = recordingDb([]);

    const result = await resolveMemberships(
      db,
      USER,
      { id: "org-a" },
      {
        now: NOW,
      },
    );

    expect(result).toEqual({ organizationIds: [], fromClaims: false });
    expect(statements.map((s) => s.kind)).toEqual(["select"]);
  });
});
