import { eq } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { AUTHZ_API_URL, AUTHZ_SERVICE_KEY } from "lib/config/env.config";
import secretsMatch from "lib/crypto/secretsMatch";
import { dbPool as db } from "lib/db/db";
import { userOrganizationTable, userTable } from "lib/db/schema";
import logger from "lib/logger";
import knownError from "lib/logging/knownError";

/**
 * Validate the internal service key with a timing-safe comparison.
 *
 * Fails closed when the server has no `AUTHZ_SERVICE_KEY` configured, and never
 * short-circuits on length, so it does not leak the key via response timing the
 * way a plain `!==` does.
 */
const isValidServiceKey = (provided: string | undefined): boolean =>
  !!provided &&
  !!AUTHZ_SERVICE_KEY &&
  secretsMatch(provided, AUTHZ_SERVICE_KEY);

interface TupleKey {
  user: string;
  relation: string;
  object: string;
}

/** Request timeout for PDP calls */
const REQUEST_TIMEOUT_MS = 10_000;

/** Max tuples per page when reading from PDP */
const PDP_PAGE_SIZE = 100;

/**
 * Build expected user-organization membership tuples from the DB.
 */
async function buildExpectedTuples(): Promise<TupleKey[]> {
  const memberships = await db
    .select({
      idpUserId: userTable.identityProviderId,
      organizationId: userOrganizationTable.organizationId,
      role: userOrganizationTable.role,
    })
    .from(userOrganizationTable)
    .innerJoin(userTable, eq(userTable.id, userOrganizationTable.userId));

  return memberships.map((m) => ({
    user: `user:${m.idpUserId}`,
    relation: m.role,
    object: `organization:${m.organizationId}`,
  }));
}

/**
 * Fetch all organization membership tuples from the PDP with pagination.
 * Filters to user->organization membership tuples only.
 */
async function fetchOrgTuplesFromPDP(): Promise<TupleKey[]> {
  if (!AUTHZ_API_URL || !AUTHZ_SERVICE_KEY) {
    throw knownError(
      "WardenNotConfigured",
      "AUTHZ_API_URL and AUTHZ_SERVICE_KEY required",
    );
  }

  const allTuples: TupleKey[] = [];
  let continuationToken: string | undefined;

  do {
    const params = new URLSearchParams({ pageSize: String(PDP_PAGE_SIZE) });
    if (continuationToken) {
      params.set("continuationToken", continuationToken);
    }

    const response = await fetch(
      `${AUTHZ_API_URL}/tuples?${params.toString()}`,
      {
        headers: { "X-Service-Key": AUTHZ_SERVICE_KEY },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );

    if (!response.ok) {
      throw knownError(
        "WardenRefused",
        `Failed to fetch tuples: ${response.status}`,
        response.status,
      );
    }

    const data = (await response.json()) as {
      tuples: TupleKey[];
      continuationToken?: string;
    };

    // Filter to organization membership tuples only
    const orgTuples = data.tuples.filter(
      (tuple) =>
        tuple.object.startsWith("organization:") &&
        tuple.user.startsWith("user:") &&
        ["owner", "admin", "member"].includes(tuple.relation),
    );

    allTuples.push(...orgTuples);
    continuationToken = data.continuationToken;
  } while (continuationToken);

  return allTuples;
}

/**
 * Compare expected vs actual tuples and return drift.
 */
function computeDrift(
  expected: TupleKey[],
  actual: TupleKey[],
): { missing: TupleKey[]; orphaned: TupleKey[] } {
  const key = (t: TupleKey) => `${t.user}|${t.relation}|${t.object}`;
  const expectedKeys = new Set(expected.map(key));
  const actualKeys = new Set(actual.map(key));

  const missing = expected.filter((t) => !actualKeys.has(key(t)));
  const orphaned = actual.filter((t) => !expectedKeys.has(key(t)));

  return { missing, orphaned };
}

/**
 * Authorization drift reporting routes.
 *
 * Compare Vortex's copy of memberships with the workspace role tuples in
 * Warden. Those tuples are Gatekeeper's: it writes and revokes them and
 * reconciles them against its own member table every 15 minutes, so these
 * routes only report and never write or delete one. Vortex's copy lags
 * Gatekeeper (a member who never signed in to Vortex has no row, a removal
 * may still be on its way), so repairing Warden from it would restore access
 * Gatekeeper revoked
 */
const authzRoutes = new Elysia({ prefix: "/authz" })
  /**
   * List expected user-organization membership tuples from the DB.
   * GET /api/v1/authz/tuples
   */
  .get(
    "/tuples",
    async ({ headers, set }) => {
      const serviceKey = headers["x-service-key"];
      if (!isValidServiceKey(serviceKey)) {
        set.status = 401;
        return { error: "Invalid or missing service key" };
      }

      const tuples = await buildExpectedTuples();

      return {
        tuples,
        count: tuples.length,
      };
    },
    {
      headers: t.Object({
        "x-service-key": t.Optional(t.String()),
      }),
    },
  )

  /**
   * Compare DB tuples vs PDP tuples and return a drift report.
   * GET /api/v1/authz/drift
   */
  .get(
    "/drift",
    async ({ headers, set }) => {
      const serviceKey = headers["x-service-key"];
      if (!isValidServiceKey(serviceKey)) {
        set.status = 401;
        return { error: "Invalid or missing service key" };
      }

      if (!AUTHZ_API_URL) {
        set.status = 400;
        return { error: "AuthZ is disabled or not configured" };
      }

      const expectedTuples = await buildExpectedTuples();
      const actualTuples = await fetchOrgTuplesFromPDP();
      const { missing, orphaned } = computeDrift(expectedTuples, actualTuples);

      return {
        expected: expectedTuples.length,
        actual: actualTuples.length,
        missing: missing.length,
        orphaned: orphaned.length,
        missingTuples: missing,
        orphanedTuples: orphaned,
      };
    },
    {
      headers: t.Object({
        "x-service-key": t.Optional(t.String()),
      }),
    },
  )

  /**
   * Report drift between Vortex's copy and Warden, changing nothing.
   * POST /api/v1/authz/reconcile
   *
   * Kept for the vortex-worker `authz-reconcile` cron, which reads `success`
   * and the counts. `deleteOrphans` and `dryRun` are accepted and ignored:
   * every call is a dry run
   */
  .post(
    "/reconcile",
    async ({ headers, set }) => {
      const serviceKey = headers["x-service-key"];
      if (!isValidServiceKey(serviceKey)) {
        set.status = 401;
        return { error: "Invalid or missing service key" };
      }

      if (!AUTHZ_API_URL) {
        set.status = 400;
        return { error: "AuthZ is disabled or not configured" };
      }

      const expectedTuples = await buildExpectedTuples();
      const actualTuples = await fetchOrgTuplesFromPDP();
      const { missing, orphaned } = computeDrift(expectedTuples, actualTuples);

      logger.info("Authz drift report (Gatekeeper owns the tuples)", {
        expected: expectedTuples.length,
        actual: actualTuples.length,
        missing: missing.length,
        orphaned: orphaned.length,
      });

      return {
        success: true,
        reportOnly: true,
        expected: expectedTuples.length,
        actual: actualTuples.length,
        missing: missing.length,
        orphaned: orphaned.length,
        written: 0,
        deleted: 0,
        errors: [] as string[],
      };
    },
    {
      headers: t.Object({
        "x-service-key": t.Optional(t.String()),
      }),
      body: t.Optional(
        t.Object({
          deleteOrphans: t.Optional(t.Boolean()),
          dryRun: t.Optional(t.Boolean()),
        }),
      ),
    },
  );

export default authzRoutes;
