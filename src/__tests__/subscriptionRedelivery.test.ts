import { describe, expect, it } from "bun:test";

import {
  planRedelivery,
  snapshotFromEventLog,
} from "lib/subscriptions/redelivery";

import type {
  DeliverySource,
  EventLogSource,
  RedeliverySubscription,
} from "lib/subscriptions/redelivery";

const ORG = "33880602-cf32-4d8d-8db3-a4a9994c5d45";
const NOW = new Date("2026-11-30T00:00:00.000Z");

const subscription: RedeliverySubscription = {
  id: "3de84118-11f3-4aac-aa31-3d2eaf4f54ef",
  organizationId: ORG,
  typePattern: "gatekeeper.user.deleted",
  sourcePattern: null,
};

const eventLogRow: EventLogSource = {
  id: "9bae786a-7453-4c76-bfc1-25f3c3a8c7c5",
  specversion: "1.0",
  type: "gatekeeper.user.deleted",
  source: "omni.gatekeeper",
  subject: "0d0eacd3-19e0-4d16-9a3b-0085266f3cdc",
  organizationId: ORG,
  data: { userId: "0d0eacd3-19e0-4d16-9a3b-0085266f3cdc" },
  correlationId: null,
  timestamp: "2026-11-29T23:36:22.893Z",
};

describe("planRedelivery from an event log row", () => {
  it("queues a pending delivery due now with the event snapshot", () => {
    const plan = planRedelivery(
      subscription,
      { kind: "eventLog", row: eventLogRow },
      NOW,
    );

    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.values).toEqual({
      subscriptionId: subscription.id,
      eventId: eventLogRow.id,
      eventType: "gatekeeper.user.deleted",
      organizationId: ORG,
      event: {
        specversion: "1.0",
        id: eventLogRow.id,
        type: "gatekeeper.user.deleted",
        source: "omni.gatekeeper",
        subject: "0d0eacd3-19e0-4d16-9a3b-0085266f3cdc",
        data: { userId: "0d0eacd3-19e0-4d16-9a3b-0085266f3cdc" },
        timestamp: eventLogRow.timestamp,
        organizationId: ORG,
      },
      status: "queued",
      attempts: 0,
      nextRetryAt: NOW.toISOString(),
    });
    expect(plan.values.event.data).toEqual({
      userId: "0d0eacd3-19e0-4d16-9a3b-0085266f3cdc",
    });
  });

  it("keeps the original event id when the operator passes it", () => {
    const plan = planRedelivery(subscription, {
      kind: "eventLog",
      row: eventLogRow,
      eventId: "811cec68-8d78-4d3c-a690-d6573640f3ba",
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.values.eventId).toBe("811cec68-8d78-4d3c-a690-d6573640f3ba");
    expect(plan.values.event.id).toBe("811cec68-8d78-4d3c-a690-d6573640f3ba");
  });

  it("refuses an event without a data object instead of sending empty data", () => {
    const plan = planRedelivery(subscription, {
      kind: "eventLog",
      row: { ...eventLogRow, data: "not-an-object" },
    });
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.status).toBe(409);
  });

  it("matches type patterns case-sensitively, like the live router", () => {
    const plan = planRedelivery(
      { ...subscription, typePattern: "Gatekeeper.User.*" },
      { kind: "eventLog", row: eventLogRow },
    );
    expect(plan.ok).toBe(false);
  });

  it("refuses a missing event", () => {
    const plan = planRedelivery(subscription, {
      kind: "eventLog",
      row: undefined,
    });
    expect(plan).toEqual({ ok: false, status: 404, error: "Event not found" });
  });

  it("refuses an event from another organization", () => {
    const plan = planRedelivery(subscription, {
      kind: "eventLog",
      row: { ...eventLogRow, organizationId: "other-org" },
    });
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.status).toBe(404);
  });

  it("refuses an event the subscription would not match", () => {
    const plan = planRedelivery(subscription, {
      kind: "eventLog",
      row: { ...eventLogRow, type: "gatekeeper.organization.deleted" },
    });
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.status).toBe(422);
  });

  it("honors the source pattern", () => {
    const plan = planRedelivery(
      { ...subscription, sourcePattern: "omni.gatekeeper" },
      { kind: "eventLog", row: { ...eventLogRow, source: "omni.forged" } },
    );
    expect(plan.ok).toBe(false);
  });
});

describe("planRedelivery from an earlier delivery", () => {
  const built = snapshotFromEventLog(eventLogRow);
  if (!built) throw new Error("fixture event has no data object");
  const snapshot = built;
  const delivery: DeliverySource = {
    id: "5f2f3b9e-6a43-4c55-9b54-4c1f6f0e9d11",
    subscriptionId: subscription.id,
    organizationId: ORG,
    event: { ...snapshot, id: "811cec68-8d78-4d3c-a690-d6573640f3ba" },
  };

  it("keeps the original event id so receivers see the same event", () => {
    const plan = planRedelivery(
      subscription,
      { kind: "delivery", row: delivery },
      NOW,
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.values.eventId).toBe("811cec68-8d78-4d3c-a690-d6573640f3ba");
    expect(plan.values.event.id).toBe("811cec68-8d78-4d3c-a690-d6573640f3ba");
  });

  it("refuses a delivery of another subscription", () => {
    const plan = planRedelivery(subscription, {
      kind: "delivery",
      row: { ...delivery, subscriptionId: "another-subscription" },
    });
    expect(plan).toEqual({
      ok: false,
      status: 404,
      error: "Delivery not found",
    });
  });

  it("refuses a delivery whose snapshot belongs to another organization", () => {
    const plan = planRedelivery(subscription, {
      kind: "delivery",
      row: { ...delivery, event: { ...snapshot, organizationId: "other" } },
    });
    expect(plan.ok).toBe(false);
  });

  it("refuses a legacy delivery that has no event snapshot", () => {
    const plan = planRedelivery(subscription, {
      kind: "delivery",
      row: { ...delivery, event: null },
    });
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.status).toBe(409);
  });
});
