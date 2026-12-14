/**
 * Visible record of a run refused by the monthly run limit.
 *
 * Background triggers (cron, polling) have no caller to return a 429 to, so a
 * refused run would otherwise vanish. This writes a terminal `cancelled` run
 * carrying a "run limit reached" error to the workflow's run history so the
 * workspace sees why its workflow stopped. The marker row is not a run that
 * executed and is never counted against the allowance.
 *
 * Throttled to one marker per workflow per hour per process, so a busy
 * trigger at its cap does not flood run history
 */

import { dbPool as db } from "lib/db/db";
import { workflowRunTable } from "lib/db/schema";
import logger from "lib/logger";
import { logSafeError } from "lib/logging/logSafeError";

/** User-facing reason stored on the marker run */
const RUN_LIMIT_REACHED_MESSAGE =
  "Run limit reached: this workspace has used all of its runs for the month. Upgrade your plan to keep running workflows.";

const MARKER_INTERVAL_MS = 60 * 60 * 1_000;

const lastMarkerAt = new Map<string, number>();

/**
 * Record that a run of `workflowId` was skipped at the monthly run limit.
 * Never throws: failing to write the marker must not break the trigger loop
 */
export async function recordRunLimitReached(
  {
    workflowId,
    organizationId,
    trigger,
  }: { workflowId: string; organizationId: string; trigger: string },
  database: typeof db = db,
  now: number = Date.now(),
): Promise<boolean> {
  logger.warn("Run skipped: monthly run limit reached", {
    workflowId,
    organizationId,
    trigger,
  });

  const last = lastMarkerAt.get(workflowId);
  if (last !== undefined && now - last < MARKER_INTERVAL_MS) return false;

  lastMarkerAt.set(workflowId, now);

  try {
    const timestamp = new Date(now).toISOString();

    await database.insert(workflowRunTable).values({
      workflowId,
      engineWorkflowId: `limit-${workflowId}-${now}`,
      engineRunId: `limit-${crypto.randomUUID()}`,
      status: "cancelled",
      startedAt: timestamp,
      completedAt: timestamp,
      input: { trigger, skippedAt: timestamp },
      error: RUN_LIMIT_REACHED_MESSAGE,
    });

    return true;
  } catch (err) {
    logger.error("Failed to record run limit marker", {
      workflowId,
      error: logSafeError(err),
    });

    return false;
  }
}
