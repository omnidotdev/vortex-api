import {
  ACCESS_TOKEN_ERROR,
  AuthenticationError,
  createAccessTokenVerifier,
  resolveAccessTokenMode,
} from "@omnidotdev/providers";
import { eq } from "drizzle-orm";

import {
  OMNI_CLAIMS_ORGANIZATIONS,
  resolveMemberships,
} from "lib/auth/membershipMirror";
import {
  AUTH_AUDIENCE,
  AUTH_AUDIENCE_MODE,
  AUTH_BASE_URL,
  AUTH_CLIENT_IDS,
} from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import { userTable } from "lib/db/schema";
import logger from "lib/logger";
import describeError from "lib/logging/describeError";

import type {
  AccessTokenVerifierConfig,
  UserInfoClaims,
} from "@omnidotdev/providers";

/** Vortex's own resource identifier, the audience its JWTs carry */
const DEFAULT_AUDIENCE = "https://api.vortex.omni.dev";

/**
 * Claim the userinfo answer is stamped with: when Gatekeeper was asked for it,
 * in milliseconds. It travels with the claims through the verifier's cache, so
 * claims served from it keep the time they were asked for (see
 * `lib/auth/membershipMirror`)
 */
const CHECKED_AT_CLAIM = "vortex:claims_checked_at";

/**
 * Wrap a fetch so a JSON object userinfo answer is stamped with when it was
 * asked for. Any other answer passes through untouched, so the verifier judges
 * it exactly as before
 * @param doFetch - The fetch to wrap
 */
const stampedFetch = (doFetch: typeof fetch): typeof fetch =>
  (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const checkedAt = Date.now();
    const response = await doFetch(input, init);
    if (!response.ok) return response;

    const text = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }

    if (!body || typeof body !== "object" || Array.isArray(body))
      return new Response(text, {
        status: response.status,
        headers: response.headers,
      });

    return Response.json(
      { ...body, [CHECKED_AT_CLAIM]: checkedAt },
      { status: response.status },
    );
  }) as typeof fetch;

/**
 * Check a bearer access token presented to Vortex
 * @returns The token's userinfo claims and when Gatekeeper was asked for them
 * @throws {AuthenticationError} When the token is refused or cannot be checked
 */
export type VerifyVortexAccessToken = (
  token: string,
) => Promise<{ claims: UserInfoClaims; checkedAt: number }>;

/**
 * Create Vortex's Gatekeeper access token check from env values. A JWT must
 * name Vortex in its audience (`AUTH_AUDIENCE`) and an opaque token must come
 * from one of Vortex's own clients (`AUTH_CLIENT_IDS`); a token refused only by
 * that policy is logged, not refused, until `AUTH_AUDIENCE_MODE=enforce`.
 * Userinfo answers are cached for 30 seconds and served for up to 5 minutes
 * while Gatekeeper cannot answer. API keys and the internal service key are
 * checked elsewhere (`lib/auth/apiKey`)
 * @param config - Raw env values, plus overrides for tests
 */
export const createVortexTokenVerifier = ({
  audience,
  mode,
  // Late-bound so the fetch in use at call time answers
  fetch: doFetch = ((...args: Parameters<typeof fetch>) =>
    globalThis.fetch(...args)) as typeof fetch,
  ...config
}: Omit<AccessTokenVerifierConfig, "audience" | "mode"> & {
  /** Raw comma-separated `AUTH_AUDIENCE` */
  audience?: string;
  /** Raw `AUTH_AUDIENCE_MODE` */
  mode?: string;
}): VerifyVortexAccessToken => {
  const verifier = createAccessTokenVerifier({
    logger: {
      info: (message: string) => logger.info(message),
      warn: (message: string) => logger.warn(message),
      // Carries the boot error when enforce mode names no client
      error: (message: string) => logger.error(message),
    },
    ...config,
    audience: (audience?.trim() || DEFAULT_AUDIENCE)
      .split(",")
      .map((value) => value.trim()),
    mode: resolveAccessTokenMode(mode),
    fetch: stampedFetch(doFetch),
  });

  return async (token) => {
    const { [CHECKED_AT_CLAIM]: stamp, ...claims } = (
      await verifier.verify(token)
    ).claims;

    return {
      claims: claims as UserInfoClaims,
      checkedAt: typeof stamp === "number" ? stamp : Date.now(),
    };
  };
};

/** Vortex's check from env, created on first use so scripts load without AUTH_BASE_URL */
let vortexTokenVerifier: VerifyVortexAccessToken | null = null;

/**
 * Check a bearer access token presented to Vortex (see
 * `createVortexTokenVerifier`), shared by GraphQL, the REST session check and
 * the run stream
 */
export const verifyVortexAccessToken: VerifyVortexAccessToken = (token) => {
  if (!AUTH_BASE_URL) {
    return Promise.reject(
      new AuthenticationError(
        "AUTH_BASE_URL is not configured",
        "AUTH_CONFIG_MISSING",
      ),
    );
  }

  vortexTokenVerifier ??= createVortexTokenVerifier({
    authBaseUrl: AUTH_BASE_URL,
    audience: AUTH_AUDIENCE,
    clientIds: AUTH_CLIENT_IDS,
    mode: AUTH_AUDIENCE_MODE,
  });

  return vortexTokenVerifier(token);
};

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
    verify = verifyVortexAccessToken,
  }: {
    db?: typeof dbPool;
    now?: () => number;
    verify?: VerifyVortexAccessToken;
  } = {},
): Promise<{
  organizationId: string;
  userId: string;
  idpUserId: string;
} | null> => {
  if (!authHeader?.startsWith("Bearer ")) return null;

  const token = authHeader.slice(7);
  if (!token) return null;

  // The copy is stamped with when Gatekeeper was asked, not when it answered
  let userinfo: UserInfoClaims;
  let claimsCheckedAt: number;
  try {
    ({ claims: userinfo, checkedAt: claimsCheckedAt } = await verify(token));
  } catch (err) {
    // A refused token is just an invalid session; only an unreachable
    // Gatekeeper is worth an error
    if (
      !(err instanceof AuthenticationError) ||
      err.code === ACCESS_TOKEN_ERROR.userinfoUnavailable
    ) {
      logger.error("Failed to reach Gatekeeper for token verification", {
        error: describeError(err),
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
