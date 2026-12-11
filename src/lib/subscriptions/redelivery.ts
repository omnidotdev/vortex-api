/**
 * Subscription redelivery planning.
 *
 * A redelivery is a fresh `subscription_delivery` row queued as `queued` and
 * due now; the worker's retry poller claims it and runs it through the normal
 * attempt path, so it is recorded, retried with backoff, and dead-lettered
 * exactly like a first delivery. The source is either an earlier delivery of
 * the same subscription (keeps its event id, so receivers see the same event)
 * or an `event_log` row (for events whose original delivery left no row)
 */

import { matchesCondition } from "./condition";
import matchGlob from "./matchGlob";

/**
 * Source event snapshot stored on a delivery. The worker rebuilds the request
 * body from it on every attempt, so the body itself is never stored
 */
export type DeliveryEventSnapshot = {
  specversion?: string;
  id: string;
  type: string;
  source: string;
  subject?: string;
  data: Record<string, unknown>;
  timestamp: string;
  organizationId: string;
  correlationId?: string;
};

/** Subscription fields redelivery planning needs */
export type RedeliverySubscription = {
  id: string;
  organizationId: string;
  typePattern: string;
  sourcePattern: string | null;
  /** CEL condition, null when the subscription has none */
  condition?: string | null;
};

/** An `event_log` row used as a redelivery source */
export type EventLogSource = {
  id: string;
  specversion: string | null;
  type: string;
  source: string;
  subject: string | null;
  organizationId: string;
  data: unknown;
  correlationId: string | null;
  timestamp: string;
};

/** An earlier delivery used as a redelivery source */
export type DeliverySource = {
  id: string;
  subscriptionId: string;
  organizationId: string;
  event: unknown;
};

/** Values for the queued delivery row */
type PlannedRedelivery = {
  subscriptionId: string;
  eventId: string;
  eventType: string;
  organizationId: string;
  event: DeliveryEventSnapshot;
  status: "queued";
  attempts: 0;
  nextRetryAt: string;
};

export type RedeliveryPlan =
  | { ok: true; values: PlannedRedelivery }
  | { ok: false; status: 404 | 409 | 422; error: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Validate a stored snapshot, returning null when it is unusable */
const parseSnapshot = (value: unknown): DeliveryEventSnapshot | null => {
  if (!isRecord(value)) return null;
  const { id, type, source, timestamp, organizationId, data } = value;
  if (
    typeof id !== "string" ||
    typeof type !== "string" ||
    typeof source !== "string" ||
    typeof timestamp !== "string" ||
    typeof organizationId !== "string" ||
    !isRecord(data)
  ) {
    return null;
  }
  return value as DeliveryEventSnapshot;
};

/**
 * Build the snapshot for an `event_log` row. `event_log` does not keep the
 * original event id, so the operator passes it (`eventId`, e.g. from the
 * worker log) to keep receiver dedupe working; otherwise the log row id
 * stands in. Returns null when the row has no object `data`
 */
export const snapshotFromEventLog = (
  row: EventLogSource,
  eventId?: string,
): DeliveryEventSnapshot | null => {
  if (!isRecord(row.data)) return null;
  return {
    specversion: row.specversion ?? "1.0",
    id: eventId ?? row.id,
    type: row.type,
    source: row.source,
    ...(row.subject ? { subject: row.subject } : {}),
    data: row.data,
    timestamp: row.timestamp,
    organizationId: row.organizationId,
    ...(row.correlationId ? { correlationId: row.correlationId } : {}),
  };
};

/**
 * Plan a redelivery of `source` to `subscription`. Refuses a source from
 * another organization or subscription, and an event the subscription would
 * never have matched, so a redelivery can only resend what the live router
 * would have sent
 */
export const planRedelivery = (
  subscription: RedeliverySubscription,
  source:
    | { kind: "eventLog"; row: EventLogSource | undefined; eventId?: string }
    | { kind: "delivery"; row: DeliverySource | undefined },
  now: Date = new Date(),
): RedeliveryPlan => {
  let snapshot: DeliveryEventSnapshot | null;

  if (source.kind === "delivery") {
    const row = source.row;
    if (!row || row.subscriptionId !== subscription.id) {
      return { ok: false, status: 404, error: "Delivery not found" };
    }
    snapshot = parseSnapshot(row.event);
    if (!snapshot) {
      return {
        ok: false,
        status: 409,
        error:
          "Delivery predates event snapshots; redeliver it by its event log id",
      };
    }
  } else {
    if (!source.row) {
      return { ok: false, status: 404, error: "Event not found" };
    }
    snapshot = snapshotFromEventLog(source.row, source.eventId);
    if (!snapshot) {
      return { ok: false, status: 409, error: "Event has no data object" };
    }
  }

  if (snapshot.organizationId !== subscription.organizationId) {
    return { ok: false, status: 404, error: "Event not found" };
  }

  if (
    !matchGlob(subscription.typePattern, snapshot.type) ||
    (subscription.sourcePattern &&
      !matchGlob(subscription.sourcePattern, snapshot.source))
  ) {
    return {
      ok: false,
      status: 422,
      error: "Event does not match the subscription's type or source pattern",
    };
  }

  if (!matchesCondition(subscription.condition, snapshot)) {
    return {
      ok: false,
      status: 422,
      error: "Event does not match the subscription's condition",
    };
  }

  return {
    ok: true,
    values: {
      subscriptionId: subscription.id,
      eventId: snapshot.id,
      eventType: snapshot.type,
      organizationId: snapshot.organizationId,
      event: snapshot,
      status: "queued",
      attempts: 0,
      nextRetryAt: now.toISOString(),
    },
  };
};
