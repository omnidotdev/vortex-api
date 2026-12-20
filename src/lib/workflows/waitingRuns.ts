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

import { and, asc, eq, inArray, isNotNull, isNull, lte, or } from "drizzle-orm";

import { cacheClient } from "lib/cache/client";
import { dbPool as db } from "lib/db/db";
import { workflowRunTable, workflowStepLogTable } from "lib/db/schema";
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

/** When a waiting run is due to be failed as timed out */
export type WaitingRunCutoffs = {
  /** A run whose collect deadline is at or before this (ms) */
  deadlineBefore: number;
  /** A run with no recorded deadline that started at or before this (ms) */
  startedBefore: number;
};

/** Fail a waiting step's log, so it does not show as running forever */
const closeWaitingStepLog = async (
  runId: string,
  stepId: string,
  error: string,
): Promise<void> => {
  await db
    .update(workflowStepLogTable)
    .set({
      status: "failed",
      error,
      completedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(workflowStepLogTable.workflowRunId, runId),
        eq(workflowStepLogTable.stepId, stepId),
        eq(workflowStepLogTable.status, "running"),
      ),
    );
};

/** What the waiting run reaper needs, injectable for tests */
type WaitingRunReaperDeps = {
  now: () => number;
  /** Waiting runs past the cutoffs, soonest deadline first */
  listDue: (cutoffs: WaitingRunCutoffs) => Promise<WaitingRun[]>;
  /** Waiting runs whose saved state to check, soonest deadline first */
  listWaiting: () => Promise<WaitingRun[]>;
  /** Whether a run's saved state still exists, or null when it cannot be checked */
  checkpointExists: (runId: string, stepId: string) => Promise<boolean | null>;
  /** Fail a run that is still waiting; false when it left waiting meanwhile */
  failWaiting: (runId: string, error: string) => Promise<boolean>;
  clearCheckpoint: (runId: string, stepId: string) => Promise<void>;
  closeWaitingStep: (
    runId: string,
    stepId: string,
    error: string,
  ) => Promise<void>;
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
 * Fail every waiting run that can no longer resume. Runs past their deadline
 * are found by it, so none is missed behind many runs that started earlier;
 * then the soonest-due runs have their saved state checked. Returns the ids
 * of the runs it failed
 */
export async function reapWaitingRuns(
  deps: WaitingRunReaperDeps,
  options: { graceMs: number; staleMs: number },
): Promise<string[]> {
  const reaped: string[] = [];

  const now = deps.now();
  const due = await deps.listDue({
    deadlineBefore: now - options.graceMs,
    startedBefore: now - options.staleMs,
  });
  const dueIds = new Set(due.map((run) => run.id));
  const unchecked = (await deps.listWaiting()).filter(
    (run) => !dueIds.has(run.id),
  );

  for (const run of [...due, ...unchecked]) {
    try {
      const error = await waitingRunFailure(run, deps, options);
      if (!error || !(await deps.failWaiting(run.id, error))) continue;

      reaped.push(run.id);

      if (run.waitingStepId) {
        await deps
          .closeWaitingStep(run.id, run.waitingStepId, error)
          .catch(() => {});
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

const waitingRunColumns = {
  id: workflowRunTable.id,
  waitingStepId: workflowRunTable.waitingStepId,
  waitingUntil: workflowRunTable.waitingUntil,
  startedAt: workflowRunTable.startedAt,
};

/** Waiting run reaper access backed by the run table and the cache */
export const waitingRunReaperDeps: WaitingRunReaperDeps = {
  now: () => Date.now(),
  listDue: ({ deadlineBefore, startedBefore }) =>
    db
      .select(waitingRunColumns)
      .from(workflowRunTable)
      .where(
        and(
          eq(workflowRunTable.status, "waiting"),
          or(
            lte(
              workflowRunTable.waitingUntil,
              new Date(deadlineBefore).toISOString(),
            ),
            and(
              isNull(workflowRunTable.waitingUntil),
              lte(
                workflowRunTable.startedAt,
                new Date(startedBefore).toISOString(),
              ),
            ),
          ),
        ),
      )
      .orderBy(asc(workflowRunTable.waitingUntil))
      .limit(WAITING_RUN_BATCH),
  listWaiting: () =>
    db
      .select(waitingRunColumns)
      .from(workflowRunTable)
      .where(
        and(
          eq(workflowRunTable.status, "waiting"),
          isNotNull(workflowRunTable.waitingStepId),
        ),
      )
      .orderBy(asc(workflowRunTable.waitingUntil))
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
  closeWaitingStep: closeWaitingStepLog,
};

const CANCELLED_STEP_ERROR =
  "The run was cancelled while this step was waiting";

/** What cancelling a run needs, injectable for tests */
type CancelRunDeps = {
  /**
   * Cancel a run that is still cancellable, returning the step it was
   * waiting on (null when it was not waiting), or null when it finished
   * meanwhile
   */
  markCancelled: (
    runId: string,
  ) => Promise<{ waitingStepId: string | null } | null>;
  clearCheckpoint: (runId: string, stepId: string) => Promise<void>;
  closeWaitingStep: (
    runId: string,
    stepId: string,
    error: string,
  ) => Promise<void>;
};

const defaultCancelDeps: CancelRunDeps = {
  // Read the waiting step under a row lock, so a run that parked after the
  // caller read it still has its wait cleaned up
  markCancelled: (runId) =>
    db.transaction(async (tx) => {
      const [run] = await tx
        .select({ waitingStepId: workflowRunTable.waitingStepId })
        .from(workflowRunTable)
        .where(
          and(
            eq(workflowRunTable.id, runId),
            inArray(workflowRunTable.status, [...CANCELLABLE_RUN_STATUSES]),
          ),
        )
        .for("update");

      if (!run) return null;

      await tx
        .update(workflowRunTable)
        .set({
          status: "cancelled",
          completedAt: new Date().toISOString(),
          waitingStepId: null,
          waitingUntil: null,
        })
        .where(eq(workflowRunTable.id, runId));

      return run;
    }),
  clearCheckpoint: clearCollectCheckpoint,
  closeWaitingStep: closeWaitingStepLog,
};

/**
 * Cancel a running, pending, or waiting run. A waiting run's saved state is
 * cleared too, so a resume that arrives later does nothing, and its waiting
 * step is closed
 */
export async function cancelRun(
  run: { id: string; status: string },
  deps: CancelRunDeps = defaultCancelDeps,
): Promise<"cancelled" | "notCancellable"> {
  if (!CANCELLABLE_RUN_STATUSES.has(run.status)) return "notCancellable";

  const cancelled = await deps.markCancelled(run.id);
  if (!cancelled) return "notCancellable";

  // The run is cancelled either way: a resume cannot claim a cancelled run,
  // so the saved state is only cleaned up early
  const { waitingStepId } = cancelled;
  if (waitingStepId) {
    const cleanups = await Promise.allSettled([
      deps.closeWaitingStep(run.id, waitingStepId, CANCELLED_STEP_ERROR),
      deps.clearCheckpoint(run.id, waitingStepId),
    ]);
    for (const cleanup of cleanups) {
      if (cleanup.status === "rejected") {
        logger.warn("Failed to clean up a cancelled run's wait", {
          runId: run.id,
          error:
            cleanup.reason instanceof Error
              ? cleanup.reason.message
              : String(cleanup.reason),
        });
      }
    }
  }

  return "cancelled";
}
