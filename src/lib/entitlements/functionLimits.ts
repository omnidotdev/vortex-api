/**
 * Clamp caller-supplied function resource limits to the plan's maximums.
 *
 * A function's `memoryMb`, `timeoutMs`, and `maxOutputBytes` are chosen by the
 * caller at registration, so without a ceiling any workspace could request
 * arbitrarily large sandboxes. Limits are clamped when a function is registered
 * (so the stored values reflect what the plan grants) and again on every
 * invocation (so a plan downgrade, or a row stored before clamping existed,
 * cannot run above the current plan)
 */

import { FEATURE_KEYS } from "./constants";
import { getPlanLimit } from "./enforce";
import { UNLIMITED } from "./resolve";

/** Function sandbox resource limits */
export interface FunctionLimits {
  memoryMb?: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

/** Map each limit field to the entitlement that caps it */
const LIMIT_KEYS = {
  memoryMb: FEATURE_KEYS.MAX_FUNCTION_MEMORY_MB,
  timeoutMs: FEATURE_KEYS.MAX_FUNCTION_TIMEOUT_MS,
  maxOutputBytes: FEATURE_KEYS.MAX_FUNCTION_OUTPUT_BYTES,
} as const satisfies Record<keyof FunctionLimits, string>;

/**
 * Return `requested` with every field capped at the plan maximum.
 *
 * Fields the caller omitted stay omitted (the worker applies its defaults,
 * which sit within every plan). Non-numeric stored values are dropped for the
 * same reason. Returns `null` when nothing was requested
 */
export const clampFunctionLimits = async (
  organizationId: string,
  requested: unknown,
  planLimit: typeof getPlanLimit = getPlanLimit,
): Promise<FunctionLimits | null> => {
  if (!requested || typeof requested !== "object") return null;

  const input = requested as Record<string, unknown>;
  const clamped: FunctionLimits = {};

  for (const [field, featureKey] of Object.entries(LIMIT_KEYS) as Array<
    [keyof FunctionLimits, string]
  >) {
    const value = input[field];

    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      continue;
    }

    const max = await planLimit(organizationId, featureKey);

    clamped[field] =
      max === UNLIMITED ? Math.floor(value) : Math.min(Math.floor(value), max);
  }

  return Object.keys(clamped).length > 0 ? clamped : null;
};
