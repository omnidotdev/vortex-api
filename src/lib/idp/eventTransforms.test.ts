/**
 * The Gatekeeper identity transforms, evaluated with JSONata as the delivery
 * worker does. A `gatekeeper.member.removed` carries `removedAt`, when
 * Gatekeeper confirmed the membership ended, and both transforms date the
 * removal by it: the CloudEvent `time` is stamped when the event is sent,
 * which for a retried delivery can come after the member rejoined, and a
 * receiver that orders membership events (Vortex's own handlers) would then
 * take a stale removal for a newer one. An event without `removedAt` (other
 * types, or one sent before Gatekeeper stamped it) keeps the event time
 */

import { describe, expect, test } from "bun:test";

import jsonata from "jsonata";

import {
  IDP_EVENT_TRANSFORM,
  MEMBER_EVENT_TRANSFORM,
} from "lib/db/seeds/eventSubscriptions.seed";

const SENT_AT = "2026-12-15T10:07:00.000Z";
const REMOVED_AT = "2026-12-15T10:00:00.000Z";

const envelope = (type: string, data: Record<string, unknown>) => ({
  specversion: "1.0",
  id: "event-1",
  source: "omni.gatekeeper",
  type,
  time: SENT_AT,
  data,
});

const run = (transform: string, event: unknown) =>
  jsonata(transform).evaluate(event);

describe.each([
  ["IDP_EVENT_TRANSFORM", IDP_EVENT_TRANSFORM],
  ["MEMBER_EVENT_TRANSFORM", MEMBER_EVENT_TRANSFORM],
])("%s", (_name, transform) => {
  test("dates a member.removed by when the membership ended", async () => {
    expect(
      await run(
        transform,
        envelope("gatekeeper.member.removed", {
          organizationId: "org-1",
          userId: "user-1",
          removedAt: REMOVED_AT,
        }),
      ),
    ).toEqual({
      eventType: "member.removed",
      organizationId: "org-1",
      userId: "user-1",
      timestamp: REMOVED_AT,
    });
  });

  test("keeps the event time for a member.removed sent without removedAt", async () => {
    const flat = await run(
      transform,
      envelope("gatekeeper.member.removed", {
        organizationId: "org-1",
        userId: "user-1",
      }),
    );

    expect(flat.timestamp).toBe(SENT_AT);
  });
});

test("a role change keeps its event time", async () => {
  expect(
    await run(
      MEMBER_EVENT_TRANSFORM,
      envelope("gatekeeper.member.role_changed", {
        organizationId: "org-1",
        userId: "user-1",
        oldRole: "member",
        newRole: "admin",
      }),
    ),
  ).toEqual({
    eventType: "member.role_changed",
    organizationId: "org-1",
    userId: "user-1",
    oldRole: "member",
    newRole: "admin",
    timestamp: SENT_AT,
  });
});
