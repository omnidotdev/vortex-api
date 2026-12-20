/**
 * Runs parked on a collect step (`waiting`).
 *
 * vortex-worker saves a waiting run's state in Valkey and records the step it
 * waits on (`waiting_step_id`) and the collect's deadline (`waiting_until`)
 * on the run. Its timeout sweeper resumes the run once the deadline passes,
 * so a run still waiting well after that, or whose saved state is gone,
 * cannot resume and is failed here. Cancelling a waiting run clears its saved
 * state, so a late resume finds nothing to continue
 */

import { and, eq, inArray } from "drizzle-orm";

import { cacheClient } from "lib/cache/client";
import { dbPool as db } from "lib/db/db";
import { workflowRunTable } from "lib/db/schema";
import logger from "lib/logger";

/** Statuses a run can be cancelled from */
export const CANCELLABLE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "pending",
  "waiting",
]);

/**
 * Key of a waiting run's saved state. Keep in sync with `checkpointKey` in
 * vortex-worker `src/dsl/run-checkpoint.ts`
 */
export const collectCheckpointKey = (runId: string, stepId: string): string =>
  `vortex:collect-run:${encodeURIComponent(runId)}:${encodeURIComponent(stepId)}`;

/** Drop a waiting run's saved state, so no resume can continue it */
const clearCollectCheckpoint = async (
  runId: string,
  stepId: string,
): Promise<void> => {
  if (cacheClient?.status !== "ready") return;

  await cacheClient.del(collectCheckpointKey(runId, stepId));
};

export type WaitingRun = {
  id: string;
  waitingStepId: string | null;
  waitingUntil: string | null;
  startedAt: string | null;
};

/** What the waiting run reaper needs, injectable for tests */
type WaitingRunReaperDeps = {
  now: () => number;
  listWaiting: () => Promise<WaitingRun[]>;
  /** Whether a run's saved state still exists, or null when it cannot be checked */
  checkpointExists: (runId: string, stepId: string) => Promise<boolean | null>;
  /** Fail a run that is still waiting; false when it left waiting meanwhile */
  failWaiting: (runId: string, error: string) => Promise<boolean>;
  clearCheckpoint: (runId: string, stepId: string) => Promise<void>;
};

const TIMED_OUT_ERROR =
  "Run stopped waiting: its collect step timed out and the run could not continue";
const STATE_LOST_ERROR =
  "Run could not resume: the state it saved while waiting was lost";

/** Why a waiting run must be failed, or null while it can still resume */
async function waitingRunFailure(
  run: WaitingRun,
  deps: WaitingRunReaperDeps,
  { graceMs, staleMs }: { graceMs: number; staleMs: number },
): Promise<string | null> {
  const now = deps.now();

  // A run parked before its deadline was recorded is held to the stale run
  // threshold instead
  const giveUpAt = run.waitingUntil
    ? Date.parse(run.waitingUntil) + graceMs
    : run.startedAt
      ? Date.parse(run.startedAt) + staleMs
      : now;
  if (giveUpAt <= now) return TIMED_OUT_ERROR;

  if (run.waitingStepId) {
    const exists = await deps.checkpointExists(run.id, run.waitingStepId);
    if (exists === false) return STATE_LOST_ERROR;
  }

  return null;
}

/**
 * Fail every waiting run that can no longer resume. Returns the ids of the
 * runs it failed
 */
export async function reapWaitingRuns(
  deps: WaitingRunReaperDeps,
  options: { graceMs: number; staleMs: number },
): Promise<string[]> {
  const reaped: string[] = [];

  for (const run of await deps.listWaiting()) {
    try {
      const error = await waitingRunFailure(run, deps, options);
      if (!error || !(await deps.failWaiting(run.id, error))) continue;

      reaped.push(run.id);

      if (run.waitingStepId) {
        await deps.clearCheckpoint(run.id, run.waitingStepId).catch(() => {});
      }
    } catch (err) {
      logger.warn("Failed to check a waiting run", {
        runId: run.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return reaped;
}

/** Most waiting runs one reaper pass checks */
const WAITING_RUN_BATCH = 500;

/** Waiting run reaper access backed by the run table and the cache */
export const waitingRunReaperDeps: WaitingRunReaperDeps = {
  now: () => Date.now(),
  listWaiting: () =>
    db
      .select({
        id: workflowRunTable.id,
        waitingStepId: workflowRunTable.waitingStepId,
        waitingUntil: workflowRunTable.waitingUntil,
        startedAt: workflowRunTable.startedAt,
      })
      .from(workflowRunTable)
      .where(eq(workflowRunTable.status, "waiting"))
      .orderBy(workflowRunTable.startedAt)
      .limit(WAITING_RUN_BATCH),
  checkpointExists: async (runId, stepId) => {
    if (cacheClient?.status !== "ready") return null;

    return (await cacheClient.exists(collectCheckpointKey(runId, stepId))) > 0;
  },
  failWaiting: async (runId, error) => {
    const failed = await db
      .update(workflowRunTable)
      .set({
        status: "failed",
        error,
        completedAt: new Date().toISOString(),
        waitingStepId: null,
        waitingUntil: null,
      })
      .where(
        and(
          eq(workflowRunTable.id, runId),
          eq(workflowRunTable.status, "waiting"),
        ),
      )
      .returning({ id: workflowRunTable.id });

    return failed.length > 0;
  },
  clearCheckpoint: clearCollectCheckpoint,
};

/** What cancelling a run needs, injectable for tests */
type CancelRunDeps = {
  /** Cancel a run that is still cancellable; false when it finished meanwhile */
  markCancelled: (runId: string) => Promise<boolean>;
  clearCheckpoint: (runId: string, stepId: string) => Promise<void>;
};

const defaultCancelDeps: CancelRunDeps = {
  markCancelled: async (runId) => {
    const cancelled = await db
      .update(workflowRunTable)
      .set({
        status: "cancelled",
        completedAt: new Date().toISOString(),
        waitingStepId: null,
        waitingUntil: null,
      })
      .where(
        and(
          eq(workflowRunTable.id, runId),
          inArray(workflowRunTable.status, [...CANCELLABLE_RUN_STATUSES]),
        ),
      )
      .returning({ id: workflowRunTable.id });

    return cancelled.length > 0;
  },
  clearCheckpoint: clearCollectCheckpoint,
};

/**
 * Cancel a running, pending, or waiting run. A waiting run's saved state is
 * cleared too, so a resume that arrives later does nothing
 */
export async function cancelRun(
  run: { id: string; status: string; waitingStepId: string | null },
  deps: CancelRunDeps = defaultCancelDeps,
): Promise<"cancelled" | "notCancellable"> {
  if (!CANCELLABLE_RUN_STATUSES.has(run.status)) return "notCancellable";

  if (!(await deps.markCancelled(run.id))) return "notCancellable";

  // The run is cancelled either way: a resume cannot claim a cancelled run,
  // so the saved state is only cleaned up early
  if (run.waitingStepId) {
    try {
      await deps.clearCheckpoint(run.id, run.waitingStepId);
    } catch (err) {
      logger.warn("Failed to clear a cancelled run's saved state", {
        runId: run.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return "cancelled";
}
