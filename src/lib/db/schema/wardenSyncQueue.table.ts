import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";

/**
 * Retired Warden sync queue. It held failed workspace role tuple writes from
 * the IDP webhook handlers for background retry; those tuples are
 * Gatekeeper's since 2026-12 (see lib/idp/webhooks.ts), so nothing queues or
 * replays a row any more, and a queued row is a stale intent that must never
 * be replayed: every boot marks any left pending or retrying superseded
 * (lib/warden/retireSyncQueue.ts), so a rolled-back image finds nothing to
 * replay. The table stays until a later migration drops it, so an image from
 * before the retirement can still be rolled back to
 * @knipignore
 */
export const wardenSyncQueueTable = pgTable(
  "warden_sync_queue",
  {
    id: generateDefaultId(),
    operation: text().notNull(), // "write" or "delete"
    tuples: jsonb()
      .notNull()
      .$type<Array<{ user: string; relation: string; object: string }>>(),
    description: text().notNull(),
    status: text().notNull().default("pending"), // pending, retrying, completed, failed
    attempts: integer().notNull().default(0),
    maxAttempts: integer().notNull().default(10),
    nextRetryAt: timestamp({ withTimezone: true }).notNull(),
    lastError: text(),
    completedAt: timestamp({ withTimezone: true }),
    createdAt: generateDefaultDate(),
  },
  (table) => [
    index("warden_sync_queue_status_retry_idx").on(
      table.status,
      table.nextRetryAt,
    ),
  ],
);
