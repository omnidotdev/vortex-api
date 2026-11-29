/**
 * DLQ replay execution-limit tests.
 *
 * Verifies that:
 *  - Single-event replay refuses when `checkExecutionCapacity` returns false
 *  - Bulk replay passes the batch size to `checkExecutionCapacity` so the
 *    entire fan-out is budgeted against the monthly limit
 *  - `checkExecutionCapacity` itself respects an `additional` budget argument
 *    and never consumes allowance (the router counts the runs it starts)
 */

import { describe, expect, test } from "bun:test";

import { checkExecutionCapacity } from "lib/entitlements/enforce";

import type { UsageStore } from "lib/entitlements/usageCounter";

// Controlled plan limit and used executions, injected into
// checkExecutionCapacity via its deps seam (billing enabled, an in-memory usage
// store, and a stubbed plan limit) so the metered path is exercised without
// mocking modules
let stubbedRunLimit = 100;
let stubbedUsed = 0;
let reserveCalls = 0;

const store: UsageStore = {
  current: async () => stubbedUsed,
  reserve: async () => {
    reserveCalls++;
    return true;
  },
};

/** Deps overriding the billing flag, usage store, and plan limit */
const deps = () => ({
  hasBilling: true,
  store,
  getPlanLimit: async () => stubbedRunLimit,
});

describe("checkExecutionCapacity with additional budget", () => {
  test("returns true when current + additional is under the limit", async () => {
    stubbedRunLimit = 100;
    stubbedUsed = 50;

    expect(await checkExecutionCapacity("org-1", 10, deps())).toBe(true);
  });

  test("returns false when current + additional would exceed the limit", async () => {
    stubbedRunLimit = 100;
    stubbedUsed = 95;

    expect(await checkExecutionCapacity("org-1", 10, deps())).toBe(false);
  });

  test("single execution (additional = 1) is bounded at the limit", async () => {
    stubbedRunLimit = 100;
    stubbedUsed = 100;

    // used(100) + 1 = 101 > 100 -> not allowed
    expect(await checkExecutionCapacity("org-1", 1, deps())).toBe(false);

    stubbedUsed = 99;
    // used(99) + 1 = 100, not > 100 -> still allowed
    expect(await checkExecutionCapacity("org-1", 1, deps())).toBe(true);
  });

  test("returns true when limit is -1 (unlimited)", async () => {
    stubbedRunLimit = -1;
    stubbedUsed = 9999;

    expect(await checkExecutionCapacity("org-1", 1000, deps())).toBe(true);
  });

  test("never consumes allowance", async () => {
    reserveCalls = 0;
    stubbedRunLimit = 100;
    stubbedUsed = 0;

    await checkExecutionCapacity("org-1", 10, deps());
    expect(reserveCalls).toBe(0);
  });
});

describe("DLQ route source enforcement", () => {
  test("dlq.ts imports checkExecutionCapacity", async () => {
    const src = await Bun.file("src/routes/dlq.ts").text();
    expect(src).toContain("checkExecutionCapacity");
  });

  test("single replay handler calls checkExecutionCapacity before publishing", async () => {
    const src = await Bun.file("src/routes/dlq.ts").text();
    const handlerStart = src.indexOf('"/:id/replay"');
    expect(handlerStart).toBeGreaterThan(-1);

    // Find the publish call within the replay handler
    const handler = src.slice(handlerStart);
    const publishIdx = handler.indexOf("eventsClient.publish");
    const isAllowedIdx = handler.indexOf("checkExecutionCapacity");

    expect(isAllowedIdx).toBeGreaterThan(-1);
    expect(publishIdx).toBeGreaterThan(-1);
    expect(isAllowedIdx).toBeLessThan(publishIdx);
  });

  test("bulk replay passes the event count to checkExecutionCapacity", async () => {
    const src = await Bun.file("src/routes/dlq.ts").text();
    // The bulk replay handler should pass `events.length` (the batch size)
    // to checkExecutionCapacity so the whole replay is budgeted at once
    expect(src).toMatch(
      /checkExecutionCapacity\(\s*organizationId,\s*events\.length\s*\)/,
    );
  });

  test("bulk replay records rejected_executions with the batch size", async () => {
    const src = await Bun.file("src/routes/dlq.ts").text();
    // When the limit is exceeded, the bulk endpoint should attribute the
    // full batch count to rejected_executions (not just 1)
    expect(src).toMatch(/"rejected_executions",\s*events\.length/);
  });
});
