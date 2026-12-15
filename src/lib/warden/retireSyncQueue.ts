import { inArray } from "drizzle-orm";

import { wardenSyncQueueTable } from "lib/db/schema";

import type { dbPool } from "lib/db/db";

/**
 * Close out the retired Warden sync queue (see wardenSyncQueue.table.ts):
 * every row still pending or retrying is marked superseded, the terminal
 * status the old poller skips. The workspace role tuples those rows meant to
 * write or delete are Gatekeeper's now, so an image from before the
 * retirement, rolled back to, finds nothing to replay over Gatekeeper's later
 * changes. Runs at every boot; answers how many rows it closed
 */
export const retireWardenSyncQueue = async (
  db: Pick<typeof dbPool, "update">,
): Promise<number> => {
  const closed = await db
    .update(wardenSyncQueueTable)
    .set({
      status: "superseded",
      completedAt: new Date(),
      lastError: "retired: workspace role tuples are Gatekeeper's",
    })
    .where(inArray(wardenSyncQueueTable.status, ["pending", "retrying"]))
    .returning({ id: wardenSyncQueueTable.id });

  return closed.length;
};
