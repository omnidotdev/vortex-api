import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { organizationRlsPolicy } from "lib/db/util/rls.util";
import { eventSubscriptionTable } from "./eventSubscription.table";

/**
 * Subscription delivery table: one row per (event, subscription) delivery.
 *
 * The row is the delivery's durable state machine (`pending` -> `delivered`
 * or `dlq`/`failed`) and the retry queue the worker polls. Every individual
 * HTTP attempt is recorded in `subscription_delivery_attempt`.
 */
export const subscriptionDeliveryTable = pgTable(
  "subscription_delivery",
  {
    id: generateDefaultId(),
    /** Parent subscription */
    subscriptionId: uuid()
      .notNull()
      .references(() => eventSubscriptionTable.id, { onDelete: "cascade" }),
    /** Original event ID that triggered delivery (stable across attempts) */
    eventId: text().notNull(),
    /** Event type for filtering/debugging */
    eventType: text().notNull(),
    /** Organization ID for scoping queries */
    organizationId: text().notNull(),
    /**
     * Snapshot of the source event. Each attempt rebuilds the request body
     * from it with the subscription's current payload mode and transform, so
     * the request body itself is never stored
     */
    event: jsonb(),
    /**
     * Legacy: request body stored by deliveries created before `event`
     * existed. Never written by new deliveries; read only as a retry fallback
     */
    payload: jsonb(),

    /**
     * Delivery status: queued (awaiting an attempt), delivered, dlq, or
     * failed. `pending` is the legacy awaiting status of older rows
     */
    status: text().notNull().default("pending"),
    /** Number of delivery attempts made so far */
    attempts: integer().notNull().default(0),
    /** HTTP response status code of the latest attempt */
    httpStatus: integer(),
    /** Error class of the latest failed attempt (e.g. `http_5xx`, `timeout`) */
    errorClass: text(),
    /** Truncated, body-free error message of the latest failed attempt */
    error: text(),

    /** When the latest attempt finished */
    lastAttemptAt: timestamp({
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    /** When the next attempt is due (also the claim lease while in flight) */
    nextRetryAt: timestamp({
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    /** When delivery completed successfully or moved to DLQ */
    completedAt: timestamp({
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),

    createdAt: generateDefaultDate(),
  },
  (table) => [
    index("subscription_delivery_sub_idx").on(table.subscriptionId),
    // Backs the worker's "already recorded for this event" check, so a
    // retried event does not deliver to a subscription twice
    index("subscription_delivery_sub_event_idx").on(
      table.subscriptionId,
      table.eventId,
    ),
    index("subscription_delivery_status_retry_idx").on(
      table.status,
      table.nextRetryAt,
    ),
    index("subscription_delivery_org_idx").on(table.organizationId),
    organizationRlsPolicy(),
  ],
);

// Relations are defined in relations.ts to avoid circular imports
