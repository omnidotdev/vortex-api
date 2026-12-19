import { ACCESS_TOKEN_ERROR, AuthenticationError } from "@omnidotdev/providers";
import { eq } from "drizzle-orm";

import { verifyVortexAccessToken } from "lib/auth/accessToken";
import {
  OMNI_CLAIMS_ORGANIZATIONS,
  resolveMemberships,
} from "lib/auth/membershipMirror";
import { dbPool } from "lib/db/db";
import { userTable } from "lib/db/schema";
import logger from "lib/logger";

/**
 * Validate an OAuth access token (a JWT must be a Vortex access token; every
 * token is checked by Gatekeeper's userinfo endpoint, cached for 30 seconds)
 * and resolve the caller's organization membership.
 *
 * Membership comes from the userinfo answer's organizations claim, live from
 * Gatekeeper, which is also written back to Vortex's copy (pruning what it no
 * longer lists). Only without the claim does the copy decide, and then only
 * rows confirmed recently (see lib/auth/membershipMirror.ts)
 *
 * @param authHeader - Authorization header value (Bearer <token>)
 * @param targetOrgId - Optional organization ID to scope the session to.
 *   When provided, validates that the user has membership in the specified
 *   org rather than picking an arbitrary first membership.
 * @returns Organization and user context, or null if invalid
 */
const validateSession = async (
  authHeader: string | undefined,
  targetOrgId?: string,
  // Database and clock are injectable so tests can supply fakes without
  // mocking modules
  {
    db = dbPool,
    now = Date.now,
  }: { db?: typeof dbPool; now?: () => number } = {},
): Promise<{
  organizationId: string;
  userId: string;
  idpUserId: string;
} | null> => {
  if (!authHeader?.startsWith("Bearer ")) return null;

  const token = authHeader.slice(7);
  if (!token) return null;

  // The copy is stamped with when Gatekeeper was asked, not when it answered
  let userinfo: Awaited<ReturnType<typeof verifyVortexAccessToken>>["claims"];
  let claimsCheckedAt: number;
  try {
    ({ claims: userinfo, checkedAt: claimsCheckedAt } =
      await verifyVortexAccessToken(token));
  } catch (err) {
    // A refused token is just an invalid session; only an unreachable
    // Gatekeeper is worth an error
    if (
      !(err instanceof AuthenticationError) ||
      err.code === ACCESS_TOKEN_ERROR.userinfoUnavailable
    ) {
      logger.error("Failed to reach Gatekeeper for token verification", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return null;
  }

  // Look up local user by IDP identity
  const user = await db.query.userTable.findFirst({
    where: eq(userTable.identityProviderId, userinfo.sub),
    columns: { id: true, identityProviderId: true },
  });

  if (!user) return null;

  const { organizationIds } = await resolveMemberships(
    db,
    user.id,
    userinfo[OMNI_CLAIMS_ORGANIZATIONS],
    { now: now(), claimsCheckedAt },
  );

  // When a target org is specified, verify the user has membership in it
  // instead of picking an arbitrary first membership (which may be the
  // wrong org for multi-org users, causing 403s in Warden)
  const organizationId = targetOrgId
    ? organizationIds.includes(targetOrgId)
      ? targetOrgId
      : undefined
    : organizationIds[0];

  if (!organizationId) return null;

  return {
    organizationId,
    userId: user.id,
    idpUserId: user.identityProviderId,
  };
};

export default validateSession;
