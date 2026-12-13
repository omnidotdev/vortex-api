/**
 * Organization-tuple forensic audit tests.
 *
 * The audit compares Warden's organization owner/admin/member tuples against
 * Gatekeeper's `member` table (the source of truth) and reports every tuple
 * that grants more than the membership does. It is read-only: the Warden reader
 * only ever issues GET requests.
 */

import { describe, expect, it } from "bun:test";

import {
  auditOrgTuples,
  highestRole,
  listOrgMembershipTuples,
} from "lib/warden/membershipAudit";

const tuple = (user: string, relation: string, org: string) => ({
  user: `user:${user}`,
  relation,
  object: `organization:${org}`,
});

describe("highestRole", () => {
  it("picks the highest role from a comma-separated value", () => {
    expect(highestRole("member,admin")).toBe("admin");
    expect(highestRole("owner")).toBe("owner");
    expect(highestRole("viewer")).toBeNull();
  });
});

describe("auditOrgTuples", () => {
  const organizations = [
    { id: "org-a", deletedAt: null },
    { id: "org-b", deletedAt: null },
    { id: "org-gone", deletedAt: "2026-12-01T00:00:00Z" },
  ];
  const memberships = [
    { userId: "alice", organizationId: "org-a", role: "admin" },
    { userId: "alice", organizationId: "org-b", role: "member" },
    { userId: "bob", organizationId: "org-gone", role: "owner" },
  ];

  it("flags a role above the membership as escalated", () => {
    const report = auditOrgTuples({
      tuples: [
        tuple("alice", "admin", "org-a"),
        tuple("alice", "admin", "org-b"),
      ],
      memberships,
      organizations,
    });

    expect(report.findings).toEqual([
      {
        tuple: tuple("alice", "admin", "org-b"),
        issue: "escalated",
        gatekeeperRole: "member",
        vortexRole: null,
      },
    ]);
  });

  it("flags tuples with no membership, on suspended orgs, and on unknown orgs", () => {
    const report = auditOrgTuples({
      tuples: [
        tuple("carol", "member", "org-a"),
        tuple("bob", "owner", "org-gone"),
        tuple("dave", "admin", "org-unknown"),
      ],
      memberships,
      organizations,
    });

    expect(report.findings.map((f) => f.issue)).toEqual([
      "not_a_member",
      "org_suspended",
      "org_missing",
    ]);
  });

  it("flags a lower role kept beside the real one as redundant", () => {
    const report = auditOrgTuples({
      tuples: [
        tuple("alice", "admin", "org-a"),
        tuple("alice", "member", "org-a"),
      ],
      memberships,
      organizations,
    });

    expect(report.findings).toEqual([
      {
        tuple: tuple("alice", "member", "org-a"),
        issue: "redundant_lower",
        gatekeeperRole: "admin",
        vortexRole: null,
      },
    ]);
  });

  it("counts expected tuples Warden is missing without flagging them", () => {
    const report = auditOrgTuples({
      tuples: [],
      memberships,
      organizations,
    });

    expect(report.findings).toEqual([]);
    expect(report.missing).toEqual([
      tuple("alice", "admin", "org-a"),
      tuple("alice", "member", "org-b"),
    ]);
  });

  it("annotates findings with the role vortex mirrored, and lists vortex rows that drifted", () => {
    const report = auditOrgTuples({
      tuples: [tuple("alice", "admin", "org-b")],
      memberships,
      organizations,
      vortexMemberships: [
        { idpUserId: "alice", organizationId: "org-a", role: "admin" },
        { idpUserId: "alice", organizationId: "org-b", role: "admin" },
        { idpUserId: "erin", organizationId: "org-a", role: "member" },
      ],
    });

    expect(report.findings[0]?.vortexRole).toBe("admin");
    expect(report.vortexDrift).toEqual([
      {
        idpUserId: "alice",
        organizationId: "org-b",
        vortexRole: "admin",
        gatekeeperRole: "member",
      },
      {
        idpUserId: "erin",
        organizationId: "org-a",
        vortexRole: "member",
        gatekeeperRole: null,
      },
    ]);
  });
});

describe("listOrgMembershipTuples", () => {
  it("pages through Warden with GET only and keeps organization role tuples", async () => {
    const calls: Array<{ url: string; method: string; key: string | null }> =
      [];

    const fetchImpl = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? "GET",
        key: headers.get("X-Service-Key"),
      });

      const page = new URL(url).searchParams.get("continuationToken");
      const body = page
        ? { tuples: [tuple("bob", "owner", "org-b")] }
        : {
            tuples: [
              tuple("alice", "admin", "org-a"),
              {
                user: "user:alice",
                relation: "editor",
                object: "workflow:wf-1",
              },
              {
                user: "team:t#member",
                relation: "member",
                object: "organization:org-a",
              },
            ],
            continuationToken: "next",
          };

      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;

    const tuples = await listOrgMembershipTuples({
      apiUrl: "http://warden.test",
      serviceKey: "key",
      fetchImpl,
    });

    expect(tuples).toEqual([
      tuple("alice", "admin", "org-a"),
      tuple("bob", "owner", "org-b"),
    ]);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(calls.every((c) => c.key === "key")).toBe(true);
    expect(calls).toHaveLength(2);
  });
});
