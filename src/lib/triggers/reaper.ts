/**
 * Stale Run Reaper
 *
 * Periodically checks for workflow runs stuck in "running" or "pending" status
 * and marks them as failed after exceeding the maximum execution time. Runs
 * stuck "waiting" on a collect step are failed once they are well past the
 * collect's deadline or their saved state is gone (see `lib/workflows/waitingRuns`)
 */

import { and, inArray, lte, sql } from "drizzle-orm";

import {
  acquireReaperLock,
  isCacheConfigured,
  releaseReaperLock,
} from "lib/cache";
import { dbPool as db } from "lib/db/db";
import { workflowRunTable } from "lib/db/schema";
import logger from "lib/logger";
import describeError from "lib/logging/describeError";
import {
  reapWaitingRuns,
  waitingRunReaperDeps,
} from "lib/workflows/waitingRuns";

const { STALE_RUN_THRESHOLD_MS: STALE_RUN_THRESHOLD_ENV, NODE_ENV } =
  process.env;
const isProdEnv = NODE_ENV === "production";

/** Check interval (5 minutes) */
const CHECK_INTERVAL_MS = 5 * 60 * 1000;

/** Maximum run duration before marking as stale (default 1 hour) */
const STALE_RUN_THRESHOLD_MS = STALE_RUN_THRESHOLD_ENV
  ? Number(STALE_RUN_THRESHOLD_ENV)
  : 3_600_000;

/**
 * How long past its collect's deadline a run may still be waiting before it
 * is failed. The worker resumes a timed out collect within seconds, so this
 * only covers a resume that is late or lost
 */
const WAITING_RUN_GRACE_MS = 15 * 60 * 1000;

let reaperInterval: ReturnType<typeof setInterval> | null = null;

/**
 * Find and mark stale runs as failed.
 */
async function reapStaleRuns(): Promise<void> {
  const token = await acquireReaperLock();
  if (!token) return;

  try {
    const threshold = new Date(Date.now() - STALE_RUN_THRESHOLD_MS);

    // A run resumed from a collect step keeps its first start; its wait ended
    // at `waiting_until`, so it is timed from there, not from before the wait
    const runningSince = sql`coalesce(${workflowRunTable.waitingUntil}, ${workflowRunTable.startedAt})`;

    const staleRuns = await db
      .update(workflowRunTable)
      .set({
        status: "failed",
        error: "Run exceeded maximum execution time",
        completedAt: new Date().toISOString(),
      })
      .where(
        and(
          inArray(workflowRunTable.status, ["running", "pending"]),
          lte(runningSince, threshold.toISOString()),
        ),
      )
      .returning({ id: workflowRunTable.id });

    if (staleRuns.length > 0) {
      logger.info("Reaped stale runs", {
        count: staleRuns.length,
        runIds: staleRuns.map((r) => r.id),
      });
    }

    const waitingRuns = await reapWaitingRuns(waitingRunReaperDeps, {
      graceMs: WAITING_RUN_GRACE_MS,
      staleMs: STALE_RUN_THRESHOLD_MS,
    });

    if (waitingRuns.length > 0) {
      logger.info("Reaped waiting runs that could not resume", {
        count: waitingRuns.length,
        runIds: waitingRuns,
      });
    }
  } catch (err) {
    logger.error("Error reaping stale runs", {
      error: describeError(err),
    });
  } finally {
    await releaseReaperLock(token);
  }
}

/**
 * Start the stale run reaper.
 */
export function startStaleRunReaper(): void {
  if (reaperInterval) {
    logger.warn("Stale run reaper already running");
    return;
  }

  if (isProdEnv && !isCacheConfigured()) {
    logger.error(
      "Cache is required in production for distributed reaper locking. Set CACHE_URL to enable",
    );
    throw new Error(
      "Cache is required for stale run reaper in production to prevent duplicate reaping",
    );
  }

  if (!isCacheConfigured()) {
    logger.warn(
      "Running without cache. Stale run reaper will work but is not safe for multi-instance deployments",
    );
  }

  logger.info("Stale run reaper started", {
    checkIntervalMs: CHECK_INTERVAL_MS,
    thresholdMs: STALE_RUN_THRESHOLD_MS,
  });

  // Run immediately on start
  reapStaleRuns();

  // Schedule periodic checks
  reaperInterval = setInterval(reapStaleRuns, CHECK_INTERVAL_MS);
}

/**
 * Stop the stale run reaper.
 */
export function stopStaleRunReaper(): void {
  if (reaperInterval) {
    clearInterval(reaperInterval);
    reaperInterval = null;
    logger.info("Stale run reaper stopped");
  }
}
