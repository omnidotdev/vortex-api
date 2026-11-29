import {
  date,
  index,
  integer,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { organizationRlsPolicy } from "lib/db/util/rls.util";

/**
 * Durable per-workspace usage counter for metered plan limits.
 *
 * One row per (organization, meter, billing period). Plan caps such as the
 * monthly execution allowance are enforced against this counter rather than by
 * counting `workflow_run` rows, because runs cascade-delete with their workflow
 * (and are pruned by retention), which would silently hand back usage. The
 * counter is only ever incremented, so deleting a workflow or its run history
 * never resets the period's usage.
 *
 * Shared with vortex-worker, which increments the same rows for the runs its
 * trigger runners and event router start
 */
export const usageCounterTable = pgTable(
  "usage_counter",
  {
    id: generateDefaultId(),
    /** IDP organization ID */
    organizationId: text().notNull(),
    /** Meter identifier (e.g. `executions`) */
    meterKey: text().notNull(),
    /** First day (UTC) of the billing period the count belongs to */
    periodStart: date({ mode: "string" }).notNull(),
    /** Units consumed in the period */
    count: integer().notNull().default(0),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.organizationId, table.meterKey, table.periodStart),
    index().on(table.periodStart),
    organizationRlsPolicy(),
  ],
);
