import { describe, expect, test } from "bun:test";

import {
  DELETION_RETRY_POLICY,
  ERASURE_RETRY_POLICY,
  deletionRetryWindowMs,
} from "lib/db/seeds/eventSubscriptions.seed";

const HOUR = 60 * 60 * 1000;

describe("deletion retry policy", () => {
  test("clears a short blip in seconds and still covers a day", () => {
    expect(DELETION_RETRY_POLICY.initialBackoffMs).toBeLessThanOrEqual(10_000);

    const hours = deletionRetryWindowMs(DELETION_RETRY_POLICY) / HOUR;
    expect(hours).toBeGreaterThan(24);
    expect(hours).toBeLessThan(25);
  });

  test("counts the worker's limits, so the window is what it really retries for", () => {
    // 5 retries from 1 second: 1 + 2 + 4 + 8 + 16
    expect(
      deletionRetryWindowMs({
        maxRetries: 5,
        initialBackoffMs: 1000,
        backoffMultiplier: 2,
      }),
    ).toBe(31_000);
    // each backoff stops at an hour: 5 + 10 + 20 + 40 minutes, then 5 hours
    expect(deletionRetryWindowMs(ERASURE_RETRY_POLICY)).toBe(6.25 * HOUR);
    // and there are at most 29
    expect(
      deletionRetryWindowMs({
        maxRetries: 1000,
        initialBackoffMs: HOUR,
        backoffMultiplier: 1,
      }),
    ).toBe(29 * HOUR);
  });
});
