/**
 * Durable monthly usage counter backing metered plan caps.
 *
 * Usage is recorded in `usage_counter` (one row per workspace, meter, and UTC
 * calendar month) instead of being derived from `workflow_run` rows, so deleting
 * a workflow (which cascades its runs) or pruning run history never hands usage
 * back. Admission is a single atomic upsert that only increments while the new
 * total stays within the limit, so concurrent triggers cannot overshoot the cap
 */

import { and, eq, sql } from "drizzle-orm";

import { dbPool as db } from "lib/db/db";
import { usageCounterTable } from "lib/db/schema";
import { UNLIMITED } from "./resolve";

/** Meter for workflow runs and function invocations (one shared allowance) */
export const EXECUTIONS_METER = "executions";

/** First day of the current UTC calendar month as `YYYY-MM-DD` */
export const currentPeriodStart = (now: Date = new Date()): string =>
  `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;

/** Storage seam for the counter, swappable in tests */
export interface UsageStore {
  /** Units consumed so far in the period */
  current(
    organizationId: string,
    meterKey: string,
    periodStart: string,
  ): Promise<number>;
  /**
   * Atomically add `units` when the new total stays within `limit`
   * (`UNLIMITED` always admits). Returns whether the units were admitted
   */
  reserve(
    organizationId: string,
    meterKey: string,
    periodStart: string,
    units: number,
    limit: number,
  ): Promise<boolean>;
}

/** Postgres-backed usage store over `usage_counter` */
export const createDbUsageStore = (database: typeof db = db): UsageStore => ({
  async current(organizationId, meterKey, periodStart) {
    const [row] = await database
      .select({ count: usageCounterTable.count })
      .from(usageCounterTable)
      .where(
        and(
          eq(usageCounterTable.organizationId, organizationId),
          eq(usageCounterTable.meterKey, meterKey),
          eq(usageCounterTable.periodStart, periodStart),
        ),
      )
      .limit(1);

    return row?.count ?? 0;
  },

  async reserve(organizationId, meterKey, periodStart, units, limit) {
    // A single request larger than the whole allowance can never fit, and the
    // insert branch of the upsert below is not guarded by the limit
    if (limit !== UNLIMITED && units > limit) return false;

    const rows = await database
      .insert(usageCounterTable)
      .values({ organizationId, meterKey, periodStart, count: units })
      .onConflictDoUpdate({
        target: [
          usageCounterTable.organizationId,
          usageCounterTable.meterKey,
          usageCounterTable.periodStart,
        ],
        set: {
          count: sql`${usageCounterTable.count} + excluded.count`,
          updatedAt: sql`now()`,
        },
        ...(limit !== UNLIMITED && {
          setWhere: sql`${usageCounterTable.count} + excluded.count <= ${limit}`,
        }),
      })
      .returning({ count: usageCounterTable.count });

    // The guarded update affects no row (and returns nothing) at the cap
    return rows.length > 0;
  },
});
