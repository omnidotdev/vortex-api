import { describe, expect, it } from "bun:test";

import {
  isValidCondition,
  matchesCondition,
} from "lib/subscriptions/condition";
import { planRedelivery } from "lib/subscriptions/redelivery";

import type { EventLogSource } from "lib/subscriptions/redelivery";

const PLATFORM_ORG = "33880602-cf32-4d8d-8db3-a4a9994c5d45";
const WORKSPACE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WORKSPACE_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const scopedCondition = `event.data.organizationId == "${WORKSPACE_A}" && event.data.channel == "threads"`;

const eventFor = (organizationId: string, channel: string) => ({
  type: "channel.variant.posted",
  source: "omni.channel",
  organizationId: PLATFORM_ORG,
  data: { organizationId, channel },
});

describe("subscription conditions", () => {
  it("accepts CEL and refuses what does not parse", () => {
    expect(isValidCondition(scopedCondition)).toBe(true);
    expect(isValidCondition('event.data.organizationId == "')).toBe(false);
  });

  it("matches every event when there is no condition", () => {
    expect(matchesCondition(null, eventFor(WORKSPACE_B, "x"))).toBe(true);
    expect(matchesCondition(undefined, eventFor(WORKSPACE_B, "x"))).toBe(true);
  });

  it("scopes delivery to one workspace's payload", () => {
    expect(
      matchesCondition(scopedCondition, eventFor(WORKSPACE_A, "threads")),
    ).toBe(true);
    expect(
      matchesCondition(scopedCondition, eventFor(WORKSPACE_B, "threads")),
    ).toBe(false);
    expect(matchesCondition(scopedCondition, eventFor(WORKSPACE_A, "x"))).toBe(
      false,
    );
  });

  it("fails closed on a condition that does not parse or evaluate", () => {
    expect(
      matchesCondition('event.data ==== "', eventFor(WORKSPACE_A, "threads")),
    ).toBe(false);
    expect(
      matchesCondition(
        "event.data.missing.deeper == 1",
        eventFor(WORKSPACE_A, "threads"),
      ),
    ).toBe(false);
  });
});

describe("planRedelivery with a condition", () => {
  const subscription = {
    id: "3de84118-11f3-4aac-aa31-3d2eaf4f54ef",
    organizationId: PLATFORM_ORG,
    typePattern: "channel.*",
    sourcePattern: "omni.channel",
    condition: scopedCondition,
  };

  const row = (organizationId: string): EventLogSource => ({
    id: "9bae786a-7453-4c76-bfc1-25f3c3a8c7c5",
    specversion: "1.0",
    type: "channel.variant.posted",
    source: "omni.channel",
    subject: null,
    organizationId: PLATFORM_ORG,
    data: { organizationId, channel: "threads" },
    correlationId: null,
    timestamp: "2026-12-11T09:00:00.000Z",
  });

  it("resends an event the condition matches", () => {
    expect(
      planRedelivery(subscription, { kind: "eventLog", row: row(WORKSPACE_A) })
        .ok,
    ).toBe(true);
  });

  it("refuses an event the live router would not have sent", () => {
    const plan = planRedelivery(subscription, {
      kind: "eventLog",
      row: row(WORKSPACE_B),
    });

    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.status).toBe(422);
  });
});
