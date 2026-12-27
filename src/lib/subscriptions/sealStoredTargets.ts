import { and, eq, isNull, notLike, or } from "drizzle-orm";

import { eventSubscriptionTable } from "lib/db/schema";
import logger from "lib/logger";
import describeError from "lib/logging/describeError";
import {
  SEALED_PREFIX,
  canSealTargetUrls,
  isSealedTargetUrl,
  openTargetUrl,
  targetColumns,
} from "./targetUrl";

import type { dbPool } from "lib/db/db";

/** A stored subscription target as the backfill reads it */
export type StoredTarget = {
  id: string;
  targetUrl: string;
  targetHint: string | null;
};

/** One row update the backfill makes */
export type TargetBackfill = {
  id: string;
  /** The stored value read, for a compare-and-set update */
  previous: string;
  targetUrl: string;
  targetHint: string;
};

/**
 * Plan the updates that bring stored targets up to date: seal every plaintext
 * URL (when a key is configured) and fill every missing hint. Rows already
 * sealed with a hint are left alone, so running it again is a no-op. A sealed
 * row that cannot be opened (mismatched key) is reported, never rewritten
 */
export const planTargetBackfill = (
  rows: readonly StoredTarget[],
  sealing: boolean,
): { updates: TargetBackfill[]; unreadable: string[] } => {
  const updates: TargetBackfill[] = [];
  const unreadable: string[] = [];

  for (const row of rows) {
    const sealed = isSealedTargetUrl(row.targetUrl);
    if ((sealed || !sealing) && row.targetHint !== null) continue;

    let columns: { targetUrl: string; targetHint: string };
    try {
      columns = targetColumns(openTargetUrl(row.targetUrl));
    } catch {
      unreadable.push(row.id);
      continue;
    }

    updates.push({
      id: row.id,
      previous: row.targetUrl,
      // Keep an already sealed value rather than re-sealing it
      targetUrl: sealed ? row.targetUrl : columns.targetUrl,
      targetHint: columns.targetHint,
    });
  }

  return { updates, unreadable };
};

/**
 * Seal the target URLs of subscriptions stored before sealing existed, and
 * fill their hints. Runs at boot and is idempotent. Each update is
 * compare-and-set on the value read, so concurrent replicas (or a write
 * landing mid-backfill) never double-seal or clobber a newer target. Logs
 * counts only, never a URL
 */
const sealStoredTargets = async (db: typeof dbPool): Promise<void> => {
  const sealing = canSealTargetUrls();

  const rows = await db
    .select({
      id: eventSubscriptionTable.id,
      targetUrl: eventSubscriptionTable.targetUrl,
      targetHint: eventSubscriptionTable.targetHint,
    })
    .from(eventSubscriptionTable)
    .where(
      or(
        isNull(eventSubscriptionTable.targetHint),
        sealing
          ? notLike(eventSubscriptionTable.targetUrl, `${SEALED_PREFIX}%`)
          : undefined,
      ),
    );

  const { updates, unreadable } = planTargetBackfill(rows, sealing);
  let updated = 0;
  let failed = unreadable.length;

  for (const subscriptionId of unreadable) {
    logger.error("Failed to open a sealed subscription target", {
      subscriptionId,
    });
  }

  for (const plan of updates) {
    try {
      const result = await db
        .update(eventSubscriptionTable)
        .set({ targetUrl: plan.targetUrl, targetHint: plan.targetHint })
        .where(
          and(
            eq(eventSubscriptionTable.id, plan.id),
            eq(eventSubscriptionTable.targetUrl, plan.previous),
          ),
        )
        .returning({ id: eventSubscriptionTable.id });
      if (result.length > 0) updated++;
    } catch (err) {
      failed++;
      logger.error("Failed to seal a subscription target", {
        subscriptionId: plan.id,
        error: describeError(err),
      });
    }
  }

  if (updated > 0 || failed > 0) {
    logger.info("Sealed stored subscription targets", {
      updated,
      failed,
      sealed: sealing,
    });
  }
};

export default sealStoredTargets;
