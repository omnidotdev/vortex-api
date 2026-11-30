import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { organizationRlsPolicy } from "lib/db/util/rls.util";
import { subscriptionDeliveryTable } from "./subscriptionDelivery.table";

/**
 * One row per HTTP attempt of a subscription delivery.
 *
 * Records outcome metadata only: never the request body, request or response
 * headers, the signing secret, or the response body
 */
export const subscriptionDeliveryAttemptTable = pgTable(
  "subscription_delivery_attempt",
  {
    id: generateDefaultId(),
    /** Parent delivery */
    deliveryId: uuid()
      .notNull()
      .references(() => subscriptionDeliveryTable.id, { onDelete: "cascade" }),
    /** Subscription the attempt targeted */
    subscriptionId: uuid().notNull(),
    /** Organization ID for scoping queries */
    organizationId: text().notNull(),
    /** 1-based attempt number within the delivery */
    attempt: integer().notNull(),
    /** Attempt outcome: succeeded or failed */
    outcome: text().notNull(),
    /** HTTP response status code, when a response was received */
    httpStatus: integer(),
    /** Error class for a failed attempt (e.g. `http_5xx`, `timeout`) */
    errorClass: text(),
    /** Truncated, body-free error message for a failed attempt */
    error: text(),
    /** Wall-clock duration of the attempt */
    durationMs: integer(),
    startedAt: timestamp({
      precision: 6,
      mode: "string",
      withTimezone: true,
    }).notNull(),
    finishedAt: timestamp({
      precision: 6,
      mode: "string",
      withTimezone: true,
    }).notNull(),
    createdAt: generateDefaultDate(),
  },
  (table) => [
    // One row per attempt number: a stale second writer fails instead of
    // recording a duplicate attempt
    uniqueIndex("subscription_delivery_attempt_delivery_attempt_idx").on(
      table.deliveryId,
      table.attempt,
    ),
    index("subscription_delivery_attempt_org_idx").on(table.organizationId),
    organizationRlsPolicy(),
  ],
);

// Relations are defined in relations.ts to avoid circular imports
