/**
 * Warden sync queue: durable retry of tuple ops that failed live, kept so the
 * latest intent for a tuple always wins.
 *
 * A queued op is a stale intent once a newer op on the same tuple has been
 * issued. Without collapsing, a write that failed (queued) and a delete of the
 * same tuple that then succeeded live would end with the poller replaying the
 * write, restoring access the delete revoked. So:
 *
 *  - every queued row holds exactly one tuple, so superseding a row supersedes
 *    exactly that tuple
 *  - enqueueing an op supersedes the older queued ops on its tuples
 *  - a live success supersedes the queued ops on its tuples that were queued
 *    before it started
 *  - the poller runs a batch oldest first and collapses it per tuple
 */

import { and, inArray, lte, or, sql } from "drizzle-orm";

import { dbPool } from "lib/db/db";
import { wardenSyncQueueTable } from "lib/db/schema";

export type TupleOperation = "write" | "delete";

export interface WardenTuple {
  user: string;
  relation: string;
  object: string;
}

/** Queue statuses the poller still acts on */
export const ACTIVE_QUEUE_STATUSES = ["pending", "retrying"] as const;

/** Status for a queued op a newer op on the same tuple replaced */
export const SUPERSEDED_STATUS = "superseded";

/** Delay before the first retry of a newly queued op */
const FIRST_RETRY_DELAY_MS = 5_000;

const tupleKey = (t: WardenTuple) => `${t.user}|${t.relation}|${t.object}`;

/** Row-level predicate: the queued row carries this tuple */
const carriesTuple = (tuple: WardenTuple) =>
  sql`${wardenSyncQueueTable.tuples} @> ${JSON.stringify([tuple])}::jsonb`;

type Db = Pick<typeof dbPool, "update" | "insert" | "transaction">;

/**
 * Mark the active queued ops on these tuples as superseded.
 *
 * @param before - Only supersede ops queued at or before this instant, so a
 *   live success never cancels a retry queued after it started
 */
export async function supersedeQueuedTuples(
  tuples: WardenTuple[],
  { before, db = dbPool }: { before?: Date; db?: Db } = {},
): Promise<void> {
  if (tuples.length === 0) return;

  await db
    .update(wardenSyncQueueTable)
    .set({ status: SUPERSEDED_STATUS, completedAt: new Date() })
    .where(
      and(
        inArray(wardenSyncQueueTable.status, [...ACTIVE_QUEUE_STATUSES]),
        or(...tuples.map(carriesTuple)),
        before
          ? lte(wardenSyncQueueTable.createdAt, before.toISOString())
          : undefined,
      ),
    );
}

/**
 * Queue a failed tuple op for background retry, one row per tuple, replacing
 * any older queued op on the same tuples so the poller never replays a stale
 * intent after this one
 */
export async function enqueueTupleOps(
  operation: TupleOperation,
  tuples: WardenTuple[],
  description: string,
  { db = dbPool }: { db?: Db } = {},
): Promise<void> {
  if (tuples.length === 0) return;

  await db.transaction(async (tx) => {
    await supersedeQueuedTuples(tuples, { db: tx });

    await tx.insert(wardenSyncQueueTable).values(
      tuples.map((tuple) => ({
        operation,
        tuples: [tuple],
        description,
        nextRetryAt: new Date(Date.now() + FIRST_RETRY_DELAY_MS),
      })),
    );
  });
}

interface QueueItem {
  id: string;
  operation: string;
  tuples: WardenTuple[];
  createdAt: string | null;
}

/** Queue time in ms, oldest-possible when unknown */
const queuedAt = (item: QueueItem) =>
  (item.createdAt ? Date.parse(item.createdAt) : 0) || 0;

interface QueuePlan {
  /** Ops to run, oldest first, each with only the tuples still current */
  run: Array<{ id: string; operation: string; tuples: WardenTuple[] }>;
  /** Items whose every tuple a newer item in the batch replaced */
  superseded: string[];
}

/**
 * Collapse a batch of queued ops so only the newest op per tuple runs, oldest
 * first. Rows written since one-tuple-per-row never overlap; this also covers
 * older multi-tuple rows and any duplicates a race left behind
 */
export function collapseQueueBatch(items: QueueItem[]): QueuePlan {
  const ordered = items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => queuedAt(a.item) - queuedAt(b.item) || a.index - b.index)
    .map(({ item }) => item);

  // The newest item touching each tuple owns it
  const owner = new Map<string, string>();
  for (const item of ordered) {
    for (const tuple of item.tuples) owner.set(tupleKey(tuple), item.id);
  }

  const plan: QueuePlan = { run: [], superseded: [] };

  for (const item of ordered) {
    const current = item.tuples.filter(
      (t) => owner.get(tupleKey(t)) === item.id,
    );

    if (current.length === 0) {
      plan.superseded.push(item.id);
    } else {
      plan.run.push({
        id: item.id,
        operation: item.operation,
        tuples: current,
      });
    }
  }

  return plan;
}
