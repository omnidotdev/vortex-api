/**
 * Organization-tuple forensic audit.
 *
 * Compares Warden's organization owner/admin/member tuples against Gatekeeper's
 * `member` table, the source of truth for membership, and reports every tuple
 * that grants more than the membership does. Read-only: the Warden reader only
 * issues GET requests, and the CLI (`src/scripts/authz/auditOrgTuples.ts`) reads
 * the databases in read-only transactions.
 *
 * Expected tuples follow Gatekeeper's own reconciler: one tuple per (user,
 * organization) at the member's highest role, none for an organization
 * scheduled for deletion (its access is suspended until restored).
 */

/** A Warden relationship tuple */
interface WardenTuple {
  user: string;
  relation: string;
  object: string;
}

/** Roles that make up an organization-membership tuple, highest first */
const ROLE_PRECEDENCE = ["owner", "admin", "member"] as const;

type OrgRole = (typeof ROLE_PRECEDENCE)[number];

/** Max tuples per page when reading from Warden (OpenFGA caps this at 100) */
const PAGE_SIZE = 100;

/** Request timeout for Warden reads */
const REQUEST_TIMEOUT_MS = 10_000;

interface GatekeeperMembership {
  /** Gatekeeper user id, the subject Warden tuples are keyed on */
  userId: string;
  organizationId: string;
  /** Raw role value, possibly comma-separated */
  role: string;
}

interface GatekeeperOrganization {
  id: string;
  /** Set while the organization is scheduled for deletion */
  deletedAt: string | null;
}

interface VortexMembership {
  idpUserId: string;
  organizationId: string;
  role: string;
}

type FindingIssue =
  /** The tuple's role outranks the member's role */
  | "escalated"
  /** The user is not a member of the organization */
  | "not_a_member"
  /** The organization is scheduled for deletion, so access is suspended */
  | "org_suspended"
  /** The organization does not exist in Gatekeeper */
  | "org_missing"
  /** A lower role kept beside the member's real role (no access impact) */
  | "redundant_lower";

interface Finding {
  tuple: WardenTuple;
  issue: FindingIssue;
  /** The member's highest Gatekeeper role, null when not a member */
  gatekeeperRole: OrgRole | null;
  /** The role vortex mirrors for the pair, null when it mirrors none */
  vortexRole: string | null;
}

interface VortexDrift {
  idpUserId: string;
  organizationId: string;
  vortexRole: string;
  gatekeeperRole: OrgRole | null;
}

interface AuditReport {
  /** Tuples that do not match a current membership */
  findings: Finding[];
  /** Expected tuples absent from Warden (Gatekeeper's reconciler adds these) */
  missing: WardenTuple[];
  /** Vortex `user_organization` rows that disagree with Gatekeeper */
  vortexDrift: VortexDrift[];
}

const rank = (role: OrgRole) => ROLE_PRECEDENCE.indexOf(role);

const pairKey = (userId: string, organizationId: string) =>
  `${userId}|${organizationId}`;

const isOrgRole = (relation: string): relation is OrgRole =>
  (ROLE_PRECEDENCE as readonly string[]).includes(relation);

/**
 * Pick the highest-privilege role from a (possibly comma-separated) role value.
 */
export function highestRole(rawRole: string): OrgRole | null {
  const roles = new Set(rawRole.split(",").map((r) => r.trim()));
  return ROLE_PRECEDENCE.find((role) => roles.has(role)) ?? null;
}

/**
 * Diff Warden's organization tuples against Gatekeeper memberships. Pure.
 */
export function auditOrgTuples({
  tuples,
  memberships,
  organizations,
  vortexMemberships = [],
}: {
  tuples: WardenTuple[];
  memberships: GatekeeperMembership[];
  organizations: GatekeeperOrganization[];
  vortexMemberships?: VortexMembership[];
}): AuditReport {
  const orgs = new Map(organizations.map((o) => [o.id, o]));

  const roleByPair = new Map<string, OrgRole>();
  for (const m of memberships) {
    const role = highestRole(m.role || "member");
    if (role) roleByPair.set(pairKey(m.userId, m.organizationId), role);
  }

  const vortexRoleByPair = new Map(
    vortexMemberships.map((m) => [
      pairKey(m.idpUserId, m.organizationId),
      m.role,
    ]),
  );

  const findings: Finding[] = [];

  for (const tuple of tuples) {
    if (
      !isOrgRole(tuple.relation) ||
      !tuple.user.startsWith("user:") ||
      !tuple.object.startsWith("organization:")
    ) {
      continue;
    }

    const userId = tuple.user.slice("user:".length);
    const organizationId = tuple.object.slice("organization:".length);
    const key = pairKey(userId, organizationId);
    const gatekeeperRole = roleByPair.get(key) ?? null;
    const org = orgs.get(organizationId);

    const issue: FindingIssue | null = !org
      ? "org_missing"
      : org.deletedAt
        ? "org_suspended"
        : !gatekeeperRole
          ? "not_a_member"
          : rank(tuple.relation) < rank(gatekeeperRole)
            ? "escalated"
            : rank(tuple.relation) > rank(gatekeeperRole)
              ? "redundant_lower"
              : null;

    if (issue) {
      findings.push({
        tuple,
        issue,
        gatekeeperRole,
        vortexRole: vortexRoleByPair.get(key) ?? null,
      });
    }
  }

  const actual = new Set(
    tuples.map((t) => `${t.user}|${t.relation}|${t.object}`),
  );
  const missing: WardenTuple[] = [];
  for (const [key, role] of roleByPair) {
    const [userId, organizationId] = key.split("|") as [string, string];
    const org = orgs.get(organizationId);
    if (!org || org.deletedAt) continue;

    const expected = {
      user: `user:${userId}`,
      relation: role,
      object: `organization:${organizationId}`,
    };
    if (
      !actual.has(`${expected.user}|${expected.relation}|${expected.object}`)
    ) {
      missing.push(expected);
    }
  }

  const vortexDrift: VortexDrift[] = [];
  for (const m of vortexMemberships) {
    const gatekeeperRole =
      roleByPair.get(pairKey(m.idpUserId, m.organizationId)) ?? null;
    if (gatekeeperRole !== m.role) {
      vortexDrift.push({
        idpUserId: m.idpUserId,
        organizationId: m.organizationId,
        vortexRole: m.role,
        gatekeeperRole,
      });
    }
  }

  return { findings, missing, vortexDrift };
}

/**
 * Read every organization owner/admin/member tuple from Warden. GET only.
 */
export async function listOrgMembershipTuples({
  apiUrl,
  serviceKey,
  fetchImpl = fetch,
}: {
  apiUrl: string;
  serviceKey?: string;
  fetchImpl?: typeof fetch;
}): Promise<WardenTuple[]> {
  const tuples: WardenTuple[] = [];
  let continuationToken: string | undefined;

  do {
    const params = new URLSearchParams({ pageSize: String(PAGE_SIZE) });
    if (continuationToken) params.set("continuationToken", continuationToken);

    const response = await fetchImpl(`${apiUrl}/tuples?${params.toString()}`, {
      method: "GET",
      headers: serviceKey ? { "X-Service-Key": serviceKey } : {},
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`Failed to read Warden tuples: ${response.status}`);
    }

    const data = (await response.json()) as {
      tuples: WardenTuple[];
      continuationToken?: string;
    };

    for (const tuple of data.tuples) {
      if (
        tuple.object.startsWith("organization:") &&
        tuple.user.startsWith("user:") &&
        isOrgRole(tuple.relation)
      ) {
        tuples.push(tuple);
      }
    }

    continuationToken = data.continuationToken || undefined;
  } while (continuationToken);

  return tuples;
}
