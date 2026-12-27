/**
 * Entitlements enforcement for Vortex.
 *
 * Thin wrapper around @omnidotdev/providers BillingProvider. Entitlements are
 * resolved with not-found/unavailable semantics (see `./resolve`): a workspace
 * with no billing account is on the free tier, an Aether outage keeps the last
 * known plan (else the free tier), and nothing ever degrades to unlimited
 * unless the plan explicitly grants it.
 */

import { SafeError } from "postgraphile/grafast";

import { hasBilling } from "lib/config/env.config";
import { ENTITLEMENTS_CACHE_TTL_MS, billing } from "lib/providers";
import { FEATURE_KEYS } from "./constants";
import {
  UNLIMITED,
  createEntitlementsResolver,
  resolveLimit,
  tierOf,
} from "./resolve";
import {
  EXECUTIONS_METER,
  createDbUsageStore,
  currentPeriodStart,
} from "./usageCounter";

import type { EntitlementsResponse } from "@omnidotdev/providers/billing";
import type { DefaultLimits, Tier } from "./resolve";
import type { UsageStore } from "./usageCounter";

/** Vortex app ID for entitlements */
const APP_ID = "vortex";

/**
 * Fallback plan limits, used when a workspace has no billing account (free),
 * when Aether is unreachable and no plan has been seen yet (free), and when a
 * plan's entitlements omit or garble a key (that tier's value).
 *
 * The SSOT for plan limits is omni-api `planConfigs.ts`, which Mosaic syncs to
 * Stripe and Aether reads via entitlements. Keep these aligned with the Vortex
 * tiers there.
 *
 * The `max_function_*` keys are not in the catalog yet; until they are, these
 * values are the plan ceilings for function resources. Free mirrors the
 * worker's defaults, and timeouts stop at the worker's 120s function execution
 * timeout
 */
const DEFAULT_LIMITS: DefaultLimits = {
  // catalog-snapshot: vortex max_workflows max_integrations max_plugins max_functions max_subscriptions max_mcp_servers max_routing_rules max_event_schemas max_executions_per_month max_users audit_logs custom_plugins sso_enabled (omni-api planConfigs.ts)
  max_workflows: { free: 5, pro: -1, team: -1 },
  max_integrations: { free: 10, pro: -1, team: -1 },
  max_plugins: { free: 2, pro: -1, team: -1 },
  max_functions: { free: 5, pro: -1, team: -1 },
  max_subscriptions: { free: 25, pro: -1, team: -1 },
  max_mcp_servers: { free: 5, pro: -1, team: -1 },
  max_routing_rules: { free: 10, pro: -1, team: -1 },
  max_event_schemas: { free: 10, pro: -1, team: -1 },
  max_executions_per_month: { free: 2500, pro: 50_000, team: 250_000 },
  max_users: { free: -1, pro: -1, team: -1 },
  audit_logs: { free: 0, pro: 0, team: 1 },
  custom_plugins: { free: 0, pro: 1, team: 1 },
  sso_enabled: { free: 0, pro: 0, team: 0 },
  max_function_memory_mb: { free: 128, pro: 512, team: 1024 },
  max_function_timeout_ms: { free: 30_000, pro: 120_000, team: 120_000 },
  max_function_output_bytes: {
    free: 1_048_576,
    pro: 5_242_880,
    team: 10_485_760,
  },
};

const resolver = createEntitlementsResolver({
  billing,
  appId: APP_ID,
  cacheTtlMs: ENTITLEMENTS_CACHE_TTL_MS,
});

/** Collaborators for entitlement reads, injectable in tests */
interface EntitlementDeps {
  hasBilling?: boolean;
  resolveEntitlements?: (
    organizationId: string,
  ) => Promise<EntitlementsResponse | null>;
}

/**
 * Get the numeric plan limit for a feature key.
 *
 * Returns -1 for unlimited, which only an explicit plan value (or self-hosting
 * without billing) can produce
 */
export const getPlanLimit = async (
  organizationId: string,
  featureKey: string,
  deps: EntitlementDeps = {},
): Promise<number> => {
  const {
    hasBilling: billingEnabled = hasBilling,
    resolveEntitlements = resolver.resolve,
  } = deps;

  // When billing is not configured (self-hosted), all limits are unlimited
  if (!billingEnabled) return UNLIMITED;

  const entitlements = await resolveEntitlements(organizationId);

  return resolveLimit(entitlements, featureKey, DEFAULT_LIMITS, APP_ID);
};

/**
 * Check whether a boolean feature is enabled for an organization.
 */
export const checkFeatureEnabled = async (
  organizationId: string,
  featureKey: string,
  deps: EntitlementDeps = {},
): Promise<boolean> => {
  const { hasBilling: billingEnabled = hasBilling } = deps;

  // When billing is not configured (self-hosted), all features are enabled
  if (!billingEnabled) return true;

  const value = await getPlanLimit(organizationId, featureKey, deps);

  return value === UNLIMITED || value > 0;
};

/**
 * Throw if the current count has reached the plan limit.
 * Passes through immediately when limit is -1 (unlimited).
 */
export const assertUnderLimit = (
  limit: number,
  count: number,
  resource: string,
): void => {
  if (limit === UNLIMITED) return;
  if (count >= limit) {
    throw new SafeError(
      `Plan limit reached: ${resource} (${count}/${limit}). Upgrade your plan to continue.`,
    );
  }
};

/**
 * Check if an organization is within its limit for a resource.
 *
 * @param entity - Object with organizationId
 * @param limitKey - The limit key to check (e.g., "max_workflows")
 * @param currentCount - Current count of resources
 * @param billingBypassOrgIds - Organization IDs exempt from billing limits
 * @knipignore Used by plugins
 */
export async function isWithinLimit(
  entity: { organizationId: string },
  limitKey: string,
  currentCount: number,
  billingBypassOrgIds: string[] = [],
): Promise<boolean> {
  // When billing is not configured (self-hosted), all limits are bypassed
  if (!hasBilling) return true;

  // Bypass check for exempt organizations (e.g., Omni internal orgs)
  if (billingBypassOrgIds.includes(entity.organizationId)) {
    return true;
  }

  return checkOrganizationLimit(entity.organizationId, limitKey, currentCount);
}

/**
 * Check if an organization is within its limit.
 * Lower-level function without bypass logic.
 */
export async function checkOrganizationLimit(
  organizationId: string,
  limitKey: string,
  currentCount: number,
  deps: EntitlementDeps = {},
): Promise<boolean> {
  const limit = await getPlanLimit(organizationId, limitKey, deps);

  return limit === UNLIMITED || currentCount < limit;
}

/**
 * Get the tier for an organization.
 * Returns "free" if org not found (no billing account yet).
 * @knipignore Used by scripts
 */
export async function getOrganizationTier(
  organizationId: string,
  deps: EntitlementDeps = {},
): Promise<Tier> {
  const {
    hasBilling: billingEnabled = hasBilling,
    resolveEntitlements = resolver.resolve,
  } = deps;

  if (!billingEnabled) return "enterprise";

  return tierOf(await resolveEntitlements(organizationId), APP_ID);
}

/**
 * Collaborators for the execution allowance checks. Each defaults to the real
 * module-level implementation; tests inject the billing flag, an in-memory
 * usage store, and a stubbed plan limit to exercise the metered path without
 * module mocking.
 */
interface ExecutionDeps {
  hasBilling?: boolean;
  store?: UsageStore;
  getPlanLimit?: (
    organizationId: string,
    featureKey: string,
  ) => Promise<number>;
  now?: Date;
}

const defaultStore = createDbUsageStore();

/**
 * Check, without consuming anything, whether `additional` executions still fit
 * in the organization's monthly allowance.
 *
 * Use for paths that only cause executions indirectly (e.g. a DLQ replay that
 * republishes events the router then turns into runs, which are admitted and
 * counted there), so the same execution is never counted twice.
 */
export async function checkExecutionCapacity(
  organizationId: string,
  additional = 1,
  deps: ExecutionDeps = {},
): Promise<boolean> {
  const {
    hasBilling: billingEnabled = hasBilling,
    store = defaultStore,
    getPlanLimit: planLimit = getPlanLimit,
    now = new Date(),
  } = deps;

  if (!billingEnabled) return true;

  const limit = await planLimit(
    organizationId,
    FEATURE_KEYS.MAX_EXECUTIONS_PER_MONTH,
  );

  if (limit === UNLIMITED) return true;

  const used = await store.current(
    organizationId,
    EXECUTIONS_METER,
    currentPeriodStart(now),
  );

  return used + additional <= limit;
}

/**
 * Admit `units` executions (workflow runs or function invocations) against the
 * organization's monthly allowance, counting them in the durable usage counter.
 *
 * Call immediately before starting the run(s). Returns `false` when the
 * allowance is exhausted, in which case nothing is consumed and the caller must
 * not start the run.
 *
 * All tiers hard-cap at their included monthly execution allowance. The
 * long-term model for paid tiers is metered overage (the SSOT defines
 * `overage_rate_per_1k`), but honoring it safely requires end-to-end billing
 * plumbing that is not yet wired: an Aether-exposed overage entitlement, a
 * Stripe metered price synced by Mosaic, and per-execution usage reporting.
 * Until that exists, allowing paid tiers past their allowance would let
 * executions run unbilled, so this hard-caps to stay truthful and avoid a
 * revenue leak. When the metered path lands, gate this on the org's overage
 * rate (admit when > 0, Aether meters it) rather than refusing.
 */
export async function reserveExecutions(
  organizationId: string,
  units = 1,
  deps: ExecutionDeps = {},
): Promise<boolean> {
  const {
    hasBilling: billingEnabled = hasBilling,
    store = defaultStore,
    getPlanLimit: planLimit = getPlanLimit,
    now = new Date(),
  } = deps;

  if (!billingEnabled) return true;

  const limit = await planLimit(
    organizationId,
    FEATURE_KEYS.MAX_EXECUTIONS_PER_MONTH,
  );

  return store.reserve(
    organizationId,
    EXECUTIONS_METER,
    currentPeriodStart(now),
    units,
    limit,
  );
}

/**
 * Drop the cached entitlements of the workspaces an entitlement change names,
 * so their next limit check refetches them from Aether.
 * @returns The workspaces dropped, and how many live cached entries that
 * removed.
 */
export const invalidateEntitlements = resolver.invalidate;
