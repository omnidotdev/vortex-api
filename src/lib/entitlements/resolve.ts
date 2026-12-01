/**
 * Entitlement resolution that never fails open to unlimited.
 *
 * Reads a workspace's entitlements through `getEntitlementsResult` so the three
 * outcomes are handled distinctly:
 *  - `success`: the workspace's real plan (remembered as the last known good)
 *  - `not_found`: no billing account yet, which is legitimately the free tier
 *  - `unavailable`: Aether is down or erroring, so the last known good
 *    entitlements are used, falling back to the free tier when none are known
 *
 * A limit is only unlimited when the plan explicitly says so (`-1` or
 * `unlimited`). A missing, empty, or unparseable value resolves to the tier
 * default instead, so a malformed entitlement can never lift a cap
 */

import type {
  BillingProvider,
  EntitlementsResponse,
} from "@omnidotdev/providers/billing";

/** Sentinel for an uncapped limit */
export const UNLIMITED = -1;

/** Known plan tiers (anything else resolves to `free`) */
const TIERS = ["free", "starter", "pro", "team", "enterprise"] as const;

export type Tier = (typeof TIERS)[number];

/** Per-feature, per-tier fallback limits */
export type DefaultLimits = Record<string, Partial<Record<Tier, number>>>;

/** Upper bound on remembered workspaces so the map cannot grow without bound */
const MAX_REMEMBERED = 10_000;

/** The billing provider's own default entitlements cache TTL */
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;

/**
 * Parse a raw entitlement value into a numeric limit.
 *
 * Aether returns entitlement values as raw JSON, so a limit arrives as a
 * number (`-1`, `250000`); a numeric string, a boolean and the `unlimited`
 * sentinel are accepted too. Returns `null` when the value is absent or
 * unparseable so the caller falls back to the tier default rather than
 * treating garbage as unlimited
 */
export const parseLimitValue = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return limitFromNumber(value);
  if (typeof value !== "string") return null;

  const normalized = value.trim().toLowerCase();

  if (normalized === "") return null;
  if (normalized === "unlimited") return UNLIMITED;
  if (normalized === "true") return 1;
  if (normalized === "false") return 0;

  return limitFromNumber(Number(normalized));
};

/** A numeric limit: `-1` is unlimited, any other negative or non-finite is invalid */
const limitFromNumber = (num: number): number | null => {
  if (!Number.isFinite(num)) return null;
  if (num === UNLIMITED) return UNLIMITED;
  if (num < 0) return null;

  return Math.floor(num);
};

/** Read the tier from an entitlements response, defaulting to `free` */
export const tierOf = (
  entitlements: EntitlementsResponse | null,
  appId: string,
): Tier => {
  // Only a string names a tier; any other shape is the free tier
  const raw = entitlements?.entitlements.find(
    (e) => e.featureKey === `${appId}:tier` || e.featureKey === "tier",
  )?.value;

  return typeof raw === "string" && (TIERS as readonly string[]).includes(raw)
    ? (raw as Tier)
    : "free";
};

/**
 * Resolve the numeric limit for a feature.
 *
 * Order: the plan's explicit entitlement value, then the tier default, then
 * the free default. A feature with no default anywhere resolves to `0` so an
 * unknown key is closed rather than unlimited
 */
export const resolveLimit = (
  entitlements: EntitlementsResponse | null,
  featureKey: string,
  defaults: DefaultLimits,
  appId: string,
): number => {
  const explicit = parseLimitValue(
    entitlements?.entitlements.find((e) => e.featureKey === featureKey)?.value,
  );

  if (explicit !== null) return explicit;

  const tier = tierOf(entitlements, appId);

  return defaults[featureKey]?.[tier] ?? defaults[featureKey]?.free ?? 0;
};

/**
 * The billing provider cache target for a workspace. The read path caches
 * under it and an entitlement event clears it, so both derive it here and
 * cannot drift apart
 */
export const entitlementCacheTarget = (organizationId: string) =>
  ({ entityType: "organization", entityId: organizationId }) as const;

/** An entitlement change, reduced to the workspaces it can name */
export interface EntitlementChangeTarget {
  /** Workspace the event names directly */
  organizationId?: string;
  /** Aether billing account the event names */
  billingAccountId?: string;
}

/**
 * Build a resolver that fetches a workspace's entitlements with
 * not-found/unavailable semantics and a last-known-good memory.
 *
 * Returns `null` for "use the free tier"
 */
export const createEntitlementsResolver = ({
  billing,
  appId,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
}: {
  billing: Pick<BillingProvider, "getEntitlementsResult" | "invalidateCache">;
  appId: string;
  /** How long the billing provider caches an answer */
  cacheTtlMs?: number;
}) => {
  const lastKnownGood = new Map<string, EntitlementsResponse>();

  /**
   * Answers the billing provider currently caches, mirrored per workspace, so
   * a clear can count the live entries it removed when the installed provider
   * returns no count. A fresh fetch returns a new object while a cache hit
   * returns the cached one, so a new object marks a new cache entry
   */
  const cachedAnswers = new Map<
    string,
    { answer: EntitlementsResponse; expiresAt: number }
  >();

  const mirrorCachedAnswer = (
    organizationId: string,
    answer: EntitlementsResponse,
  ) => {
    if (cachedAnswers.get(organizationId)?.answer === answer) return;

    cachedAnswers.delete(organizationId);
    cachedAnswers.set(organizationId, {
      answer,
      expiresAt: Date.now() + cacheTtlMs,
    });

    if (cachedAnswers.size > MAX_REMEMBERED) {
      const oldest = cachedAnswers.keys().next().value;
      if (oldest !== undefined) cachedAnswers.delete(oldest);
    }
  };

  /**
   * Workspaces seen per Aether billing account. An entitlement event names
   * only the billing account, while the billing provider caches by workspace,
   * so this maps the event back to the workspaces it must drop. Bounded, least
   * recently read account evicted first: an evicted account only waits out the
   * provider's cache TTL for its next plan change
   */
  const workspacesByBillingAccount = new Map<string, Set<string>>();

  const recordBillingAccount = (
    organizationId: string,
    billingAccountId: string | undefined,
  ) => {
    if (!billingAccountId) return;

    const workspaces =
      workspacesByBillingAccount.get(billingAccountId) ?? new Set<string>();
    workspaces.add(organizationId);

    // Reinsert so map order tracks recency, then evict the stalest account
    workspacesByBillingAccount.delete(billingAccountId);
    workspacesByBillingAccount.set(billingAccountId, workspaces);

    if (workspacesByBillingAccount.size > MAX_REMEMBERED) {
      const stalest = workspacesByBillingAccount.keys().next().value;
      if (stalest !== undefined) workspacesByBillingAccount.delete(stalest);
    }
  };

  const resolve = async (
    organizationId: string,
  ): Promise<EntitlementsResponse | null> => {
    let result: Awaited<ReturnType<BillingProvider["getEntitlementsResult"]>>;

    const { entityType, entityId } = entitlementCacheTarget(organizationId);

    try {
      result = await billing.getEntitlementsResult(entityType, entityId, appId);
    } catch (err) {
      result = {
        status: "unavailable",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (result.status === "success") {
      mirrorCachedAnswer(organizationId, result.data);
      recordBillingAccount(organizationId, result.data.billingAccountId);

      // Re-insert so the map stays ordered by recency for eviction
      lastKnownGood.delete(organizationId);
      lastKnownGood.set(organizationId, result.data);

      if (lastKnownGood.size > MAX_REMEMBERED) {
        const oldest = lastKnownGood.keys().next().value;
        if (oldest !== undefined) lastKnownGood.delete(oldest);
      }

      return result.data;
    }

    // No billing account: the workspace is on the free tier
    if (result.status === "not_found") return null;

    // Billing unreachable: keep the last plan seen, else the free tier
    return lastKnownGood.get(organizationId) ?? null;
  };

  /** Drop the remembered entitlements for a workspace (plan changed) */
  const forget = (organizationId?: string) => {
    if (organizationId) lastKnownGood.delete(organizationId);
    else lastKnownGood.clear();
  };

  /** Drop a workspace's cached entitlements, returning the live entries removed */
  const clearCachedEntitlements = (organizationId: string): number => {
    const mirrored = cachedAnswers.get(organizationId);
    cachedAnswers.delete(organizationId);
    lastKnownGood.delete(organizationId);

    const { entityType, entityId } = entitlementCacheTarget(organizationId);
    const removed: unknown = billing.invalidateCache?.(entityType, entityId);

    // A provider that predates the count returns nothing, so the mirror
    // stands in
    if (typeof removed === "number") return removed;

    return mirrored && Date.now() <= mirrored.expiresAt ? 1 : 0;
  };

  /**
   * Drop the cached and remembered entitlements of the workspaces an
   * entitlement change names: the workspace itself, and every workspace read
   * under its billing account, so the next limit check refetches them from
   * Aether. An account never read here has nothing cached to drop.
   * @returns The workspaces dropped, and how many live cached entries that
   * removed.
   */
  const invalidate = ({
    organizationId,
    billingAccountId,
  }: EntitlementChangeTarget): { workspaces: string[]; cleared: number } => {
    const dropped = new Set<string>();

    if (organizationId) dropped.add(organizationId);
    if (billingAccountId)
      for (const workspace of workspacesByBillingAccount.get(
        billingAccountId,
      ) ?? [])
        dropped.add(workspace);

    let cleared = 0;
    for (const workspace of dropped)
      cleared += clearCachedEntitlements(workspace);

    return { workspaces: [...dropped], cleared };
  };

  return { resolve, forget, invalidate };
};
