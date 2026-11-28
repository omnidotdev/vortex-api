import validateApiKeyImpl from "lib/auth/apiKey";
import validateSessionImpl from "lib/auth/session";
import {
  PLATFORM_ORG_ID,
  SELF_HOST_ORG_ID,
  SELF_HOST_OWNER_IDP_ID,
  SELF_HOST_OWNER_NAME,
  SELF_HOST_OWNER_USER_ID,
  isSelfHost as isSelfHostDefault,
} from "lib/config/env.config";

/**
 * Collaborators for {@link resolveAuth}. Each defaults to the real validator;
 * tests inject fakes to exercise the API-key/session fallback wiring without
 * mocking modules.
 */
interface ResolveAuthDeps {
  validateApiKey?: typeof validateApiKeyImpl;
  validateSession?: typeof validateSessionImpl;
  isSelfHost?: boolean;
}

/**
 * Resolve authentication from an Authorization header.
 *
 * Tries API key validation first (Gatekeeper `omni_*` keys and internal
 * service keys), then falls back to OAuth Bearer session token validation.
 *
 * @param authHeader - Authorization header value
 * @param targetOrgId - Optional organization ID to scope the session to.
 *   Only applies to session-based auth (not API keys, which already carry
 *   their org binding).
 * @returns Organization context or null if both methods fail
 */
const resolveAuth = async (
  authHeader: string | undefined,
  targetOrgId?: string,
  {
    validateApiKey = validateApiKeyImpl,
    validateSession = validateSessionImpl,
    isSelfHost = isSelfHostDefault,
  }: ResolveAuthDeps = {},
): Promise<{
  organizationId: string;
  name?: string;
  userId?: string;
  idpUserId?: string;
  isServiceKey?: boolean;
} | null> => {
  // Self-host single-owner mode: every request is the owner. There is no
  // external Gatekeeper to verify a token against, so resolve to the fixed
  // owner principal (seeded on boot) without consulting the validators
  if (isSelfHost) {
    return {
      organizationId: SELF_HOST_ORG_ID,
      userId: SELF_HOST_OWNER_USER_ID,
      idpUserId: SELF_HOST_OWNER_IDP_ID,
      name: SELF_HOST_OWNER_NAME,
    };
  }

  // Try API key first (fastest path for service-to-service and CLI usage)
  const apiKeyInfo = await validateApiKey(authHeader);
  if (apiKeyInfo) return apiKeyInfo;

  // Fall back to session token (vortex-app OAuth flow)
  const sessionInfo = await validateSession(authHeader, targetOrgId);
  if (sessionInfo) return sessionInfo;

  return null;
};

/**
 * Effective org for an ingested event. A trusted service key may act on behalf
 * of a specific org via the `x-on-behalf-of-org` header (service-to-service
 * delegation); every other caller uses the org bound to its credential.
 */
export const resolveEventOrg = (
  authInfo: { organizationId: string; isServiceKey?: boolean },
  onBehalfOf: string | undefined,
): string =>
  authInfo.isServiceKey && onBehalfOf ? onBehalfOf : authInfo.organizationId;

/**
 * Reserved CloudEvents `source` for platform/system events (e.g. the Omni API's
 * `platform.plan.*` mutations). Events under this source can trigger
 * platform-wide side effects downstream (the vortex-worker bridges them to a
 * tier-sync entitlement reseed), so only the internal service principal may
 * claim it.
 */
export const PLATFORM_EVENT_SOURCE = "omni.platform";

/**
 * Prefix of every first-party product source (`omni.aether`, `omni.gatekeeper`,
 * `omni.fractal`, ...). Platform subscriptions act on these sources (billing
 * suspension, entitlement changes, identity lifecycle), so a tenant key that
 * could claim one could forge a platform event
 */
const RESERVED_SOURCE_PREFIX = "omni.";

/**
 * Effective CloudEvents `source` for an ingested event, pinned to the
 * authenticated principal. The reserved platform source (`omni.platform`) may
 * only be set by the internal service principal. Every other first-party
 * source (any `omni.*`) may only be set by the service principal or a key of
 * the platform organization. A tenant may use any source outside that
 * namespace. A refused source returns `null` so the ingest endpoint can reject
 * the request. When no source is supplied it defaults to the credential name,
 * which is held to the same rule.
 */
export const resolveEventSource = (
  authInfo: {
    name?: string;
    isServiceKey?: boolean;
    organizationId?: string;
  },
  requestedSource: string | undefined,
  // Self-host has a single owner, who is the platform
  platformOrgId: string | undefined = isSelfHostDefault
    ? SELF_HOST_ORG_ID
    : PLATFORM_ORG_ID,
): string | null => {
  const source = requestedSource || authInfo.name || "unknown";
  const normalized = source.trim().toLowerCase();

  if (normalized === PLATFORM_EVENT_SOURCE) {
    return authInfo.isServiceKey ? source : null;
  }

  if (normalized.startsWith(RESERVED_SOURCE_PREFIX)) {
    const isPlatformPrincipal =
      authInfo.isServiceKey === true ||
      (!!platformOrgId && authInfo.organizationId === platformOrgId);
    return isPlatformPrincipal ? source : null;
  }

  return source;
};

export default resolveAuth;
