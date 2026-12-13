/**
 * Read-only forensic audit of Warden organization-membership tuples.
 *
 * Lists every Warden `organization` owner/admin/member tuple that does not
 * match a current membership in Gatekeeper's `member` table (the source of
 * truth), e.g. an admin or owner tuple vortex wrote for a user who is only a
 * member there, or a tuple for a user removed from the organization.
 *
 * Dry-run only. It never writes: Warden is read with GET requests only, and
 * both databases are read inside `BEGIN TRANSACTION READ ONLY`, which Postgres
 * enforces. Prefer read-only database roles as well. Nothing here applies the
 * findings; `proposedDeletes` in the JSON output is for a person to review.
 *
 * Env:
 *   AUTHZ_API_URL            Warden API base URL (required)
 *   AUTHZ_SERVICE_KEY        Warden service key (required)
 *   GATEKEEPER_DATABASE_URL  Gatekeeper database, read-only role (required)
 *   GATEKEEPER_DB_SCHEMA     Schema holding `member` and `organization` when
 *                            not on the connection's search_path (optional)
 *   DATABASE_URL             Vortex database, read-only role (optional): adds
 *                            the role vortex mirrors to each finding and lists
 *                            vortex rows that disagree with Gatekeeper
 *
 * Usage:
 *   bun authz:audit            # summary and findings
 *   bun authz:audit --json     # full report as JSON on stdout
 */

import { Client } from "pg";

import {
  auditOrgTuples,
  listOrgMembershipTuples,
} from "lib/warden/membershipAudit";

const {
  AUTHZ_API_URL,
  AUTHZ_SERVICE_KEY,
  GATEKEEPER_DATABASE_URL,
  GATEKEEPER_DB_SCHEMA,
  DATABASE_URL,
} = process.env;

const asJson = process.argv.includes("--json");

/** Per-statement ceiling for the read queries */
const STATEMENT_TIMEOUT_MS = 60_000;

/** Higher number sorts first */
const SEVERITY: Record<string, number> = {
  escalated: 4,
  not_a_member: 3,
  org_suspended: 3,
  org_missing: 3,
  redundant_lower: 1,
};

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

/**
 * Run queries in a read-only transaction that is always rolled back.
 */
async function readOnly<T>(
  connectionString: string,
  schema: string | undefined,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({
    connectionString,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    application_name: "vortex-authz-audit",
  });

  await client.connect();

  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    if (schema) {
      await client.query(`SET LOCAL search_path TO "${schema}"`);
    }
    return await fn(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

async function main() {
  if (!AUTHZ_API_URL || !AUTHZ_SERVICE_KEY) {
    fail("AUTHZ_API_URL and AUTHZ_SERVICE_KEY are required");
  }
  if (!GATEKEEPER_DATABASE_URL) {
    fail("GATEKEEPER_DATABASE_URL is required");
  }
  if (GATEKEEPER_DB_SCHEMA && !/^[a-z_][a-z0-9_]*$/i.test(GATEKEEPER_DB_SCHEMA)) {
    fail("GATEKEEPER_DB_SCHEMA must be a plain schema name");
  }

  const log = asJson ? console.error : console.log;
  log("Read-only audit: nothing is written to Warden or any database\n");

  const gatekeeper = await readOnly(
    GATEKEEPER_DATABASE_URL as string,
    GATEKEEPER_DB_SCHEMA,
    async (client) => {
      const members = await client.query<{
        user_id: string;
        organization_id: string;
        role: string;
      }>("SELECT user_id, organization_id, role FROM member");
      const organizations = await client.query<{
        id: string;
        deleted_at: Date | null;
      }>("SELECT id, deleted_at FROM organization");

      return {
        memberships: members.rows.map((m) => ({
          userId: m.user_id,
          organizationId: m.organization_id,
          role: m.role,
        })),
        organizations: organizations.rows.map((o) => ({
          id: o.id,
          deletedAt: o.deleted_at ? o.deleted_at.toISOString() : null,
        })),
      };
    },
  );

  const vortexMemberships = DATABASE_URL
    ? await readOnly(DATABASE_URL, undefined, async (client) => {
        const rows = await client.query<{
          idp_user_id: string;
          organization_id: string;
          role: string;
        }>(`
          SELECT u.identity_provider_id::text AS idp_user_id,
                 uo.organization_id,
                 uo.role
          FROM user_organization uo
          JOIN "user" u ON u.id = uo.user_id
        `);
        return rows.rows.map((r) => ({
          idpUserId: r.idp_user_id,
          organizationId: r.organization_id,
          role: r.role,
        }));
      })
    : undefined;

  const tuples = await listOrgMembershipTuples({
    apiUrl: AUTHZ_API_URL as string,
    serviceKey: AUTHZ_SERVICE_KEY,
  });

  const report = auditOrgTuples({
    tuples,
    memberships: gatekeeper.memberships,
    organizations: gatekeeper.organizations,
    vortexMemberships,
  });

  const findings = [...report.findings].sort(
    (a, b) => (SEVERITY[b.issue] ?? 0) - (SEVERITY[a.issue] ?? 0),
  );

  const counts = findings.reduce<Record<string, number>>((acc, f) => {
    acc[f.issue] = (acc[f.issue] ?? 0) + 1;
    return acc;
  }, {});

  log(`Gatekeeper memberships: ${gatekeeper.memberships.length}`);
  log(`Warden organization tuples: ${tuples.length}`);
  if (vortexMemberships) {
    log(`Vortex mirrored memberships: ${vortexMemberships.length}`);
  }
  log(`Findings: ${findings.length} ${JSON.stringify(counts)}`);
  log(
    `Missing (expected, absent; Gatekeeper's reconciler adds these): ${report.missing.length}`,
  );
  if (vortexMemberships) {
    log(`Vortex rows disagreeing with Gatekeeper: ${report.vortexDrift.length}`);
  }
  log(
    "Memberships can change while this runs: re-run to confirm a finding before acting on it\n",
  );

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          ...report,
          findings,
          // For review only: never applied by this script
          proposedDeletes: findings.map((f) => f.tuple),
        },
        null,
        2,
      ),
    );
    return;
  }

  for (const f of findings) {
    console.log(
      [
        f.issue.padEnd(15),
        `${f.tuple.user}#${f.tuple.relation}@${f.tuple.object}`,
        `gatekeeper=${f.gatekeeperRole ?? "none"}`,
        vortexMemberships ? `vortex=${f.vortexRole ?? "none"}` : "",
      ]
        .filter(Boolean)
        .join("  "),
    );
  }

  if (vortexMemberships && report.vortexDrift.length > 0) {
    console.log("\nVortex rows disagreeing with Gatekeeper:");
    for (const d of report.vortexDrift) {
      console.log(
        `  user:${d.idpUserId} @ organization:${d.organizationId}  vortex=${d.vortexRole}  gatekeeper=${d.gatekeeperRole ?? "none"}`,
      );
    }
  }
}

main().catch((error) => {
  console.error(
    "Audit failed:",
    error instanceof Error ? error.message : String(error),
  );
  process.exit(1);
});
