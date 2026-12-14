/**
 * Distributed locking utilities using cache.
 *
 * Uses SET NX EX pattern for simple distributed locks.
 * Falls back to always-acquire if cache is not configured (single-instance mode).
 */

import { randomUUID } from "node:crypto";

import logger from "lib/logger";
import { cacheClient } from "./client";

/**
 * Module-level handle to the default cache client, so injectable lock helpers
 * can name their parameter `cacheClient` (matching the rest of the module)
 * without the parameter shadowing the import in its own default value.
 */
const defaultCacheClient = cacheClient;

/**
 * How long a fired cron occurrence stays claimed. Far longer than the 60s check
 * interval, so an instance whose check runs late for the same occurrence still
 * sees the claim
 */
const CRON_OCCURRENCE_TTL_SECONDS = 3600;

const CRON_OCCURRENCE_PREFIX = "vortex:cron:fired:";

/**
 * Claim one scheduled occurrence of a cron workflow, so exactly one instance
 * runs it.
 *
 * Keyed by the workflow and the occurrence's scheduled time, and never
 * released: the claim outlives every instance's check for that occurrence.
 * A lock released after the run (the previous design) let a second instance,
 * whose check window still covered the occurrence, run it again.
 * @param workflowId - Workflow the occurrence belongs to
 * @param occurrence - The occurrence's scheduled time
 * @returns true when this caller claimed it (always, without a cache), false
 * when another instance already did or on error
 */
export async function claimCronOccurrence(
  workflowId: string,
  occurrence: Date,
  cacheClient: typeof defaultCacheClient = defaultCacheClient,
): Promise<boolean> {
  // No cache = single instance mode, nothing to coordinate
  if (!cacheClient) {
    return true;
  }

  const key = `${CRON_OCCURRENCE_PREFIX}${workflowId}:${occurrence.getTime()}`;

  try {
    const result = await cacheClient.set(
      key,
      randomUUID(),
      "EX",
      CRON_OCCURRENCE_TTL_SECONDS,
      "NX",
    );

    return result === "OK";
  } catch (err) {
    logger.error("Failed to claim cron occurrence", {
      workflowId,
      error: err instanceof Error ? err.message : String(err),
    });

    return false;
  }
}

/**
 * Lua script for compare-and-delete.
 * Only deletes the key if the value matches the provided token,
 * preventing one instance from releasing another's lock.
 */
const COMPARE_AND_DELETE_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

const AUTHZ_SYNC_LOCK_TTL_SECONDS = 60; // Slightly longer than 30s poll interval

const AUTHZ_SYNC_LOCK_KEY = "vortex:warden-sync:lock";

const REAPER_LOCK_TTL_SECONDS = 300; // 5 min, matches check interval

const REAPER_LOCK_KEY = "vortex:reaper:lock";

const RETENTION_LOCK_TTL_SECONDS = 600; // 10 min, generous for a batched sweep

const RETENTION_LOCK_KEY = "vortex:retention:lock";

/**
 * Acquire the global reaper lock with ownership token.
 *
 * Uses SET NX EX with a random UUID token so only the holder can release.
 * @returns Ownership token on success, null if lock is already held or on error
 */
export async function acquireReaperLock(): Promise<string | null> {
  // No cache = single instance mode, return a token to keep the API consistent
  if (!cacheClient) {
    return randomUUID();
  }

  const token = randomUUID();

  try {
    const result = await cacheClient.set(
      REAPER_LOCK_KEY,
      token,
      "EX",
      REAPER_LOCK_TTL_SECONDS,
      "NX",
    );

    return result === "OK" ? token : null;
  } catch (err) {
    logger.error("Failed to acquire reaper lock", {
      error: err instanceof Error ? err.message : String(err),
    });

    return null;
  }
}

/**
 * Release the global reaper lock with ownership verification.
 *
 * Uses a Lua compare-and-delete script so only the token holder can release.
 * @param token - Ownership token returned by `acquireReaperLock`
 * @returns true if the lock was released, false if token didn't match or on error
 */
export async function releaseReaperLock(token: string): Promise<boolean> {
  // No cache = single instance mode, nothing to release
  if (!cacheClient) {
    return true;
  }

  try {
    const result = await cacheClient.eval(
      COMPARE_AND_DELETE_SCRIPT,
      1,
      REAPER_LOCK_KEY,
      token,
    );

    return result === 1;
  } catch (err) {
    logger.error("Failed to release reaper lock", {
      error: err instanceof Error ? err.message : String(err),
    });

    return false;
  }
}

/**
 * Acquire the global event-log retention lock with ownership token.
 *
 * Uses SET NX EX with a random UUID token so only the holder can release.
 * @returns Ownership token on success, null if lock is already held or on error
 */
export async function acquireRetentionLock(): Promise<string | null> {
  // No cache = single instance mode, return a token to keep the API consistent
  if (!cacheClient) {
    return randomUUID();
  }

  const token = randomUUID();

  try {
    const result = await cacheClient.set(
      RETENTION_LOCK_KEY,
      token,
      "EX",
      RETENTION_LOCK_TTL_SECONDS,
      "NX",
    );

    return result === "OK" ? token : null;
  } catch (err) {
    logger.error("Failed to acquire retention lock", {
      error: err instanceof Error ? err.message : String(err),
    });

    return null;
  }
}

/**
 * Release the global event-log retention lock with ownership verification.
 *
 * Uses a Lua compare-and-delete script so only the token holder can release.
 * @param token - Ownership token returned by `acquireRetentionLock`
 * @returns true if the lock was released, false if token didn't match or on error
 */
export async function releaseRetentionLock(token: string): Promise<boolean> {
  // No cache = single instance mode, nothing to release
  if (!cacheClient) {
    return true;
  }

  try {
    const result = await cacheClient.eval(
      COMPARE_AND_DELETE_SCRIPT,
      1,
      RETENTION_LOCK_KEY,
      token,
    );

    return result === 1;
  } catch (err) {
    logger.error("Failed to release retention lock", {
      error: err instanceof Error ? err.message : String(err),
    });

    return false;
  }
}

/**
 * Acquire the Warden sync poller lock with ownership token.
 *
 * @returns Ownership token on success, null if lock is already held or on error
 */
export async function acquireWardenSyncLock(): Promise<string | null> {
  if (!cacheClient) {
    return randomUUID();
  }

  const token = randomUUID();

  try {
    const result = await cacheClient.set(
      AUTHZ_SYNC_LOCK_KEY,
      token,
      "EX",
      AUTHZ_SYNC_LOCK_TTL_SECONDS,
      "NX",
    );

    return result === "OK" ? token : null;
  } catch (err) {
    logger.error("Failed to acquire Warden sync lock", {
      error: err instanceof Error ? err.message : String(err),
    });

    return null;
  }
}

/**
 * Release the Warden sync poller lock with ownership verification.
 *
 * @param token - Ownership token returned by `acquireWardenSyncLock`
 * @returns true if the lock was released, false if token didn't match or on error
 */
export async function releaseWardenSyncLock(token: string): Promise<boolean> {
  if (!cacheClient) {
    return true;
  }

  try {
    const result = await cacheClient.eval(
      COMPARE_AND_DELETE_SCRIPT,
      1,
      AUTHZ_SYNC_LOCK_KEY,
      token,
    );

    return result === 1;
  } catch (err) {
    logger.error("Failed to release Warden sync lock", {
      error: err instanceof Error ? err.message : String(err),
    });

    return false;
  }
}
