import { afterEach, describe, expect, it, mock } from "bun:test";

import { claimCronOccurrence } from "lib/cache/locks";

import type { cacheClient } from "lib/cache/client";

// Fake cache client injected into the lock functions (a non-null client
// exercises the distributed-lock path without a real Valkey connection)
const mockSet = mock<() => Promise<string | null>>(async () => "OK");
const mockEval = mock<() => Promise<number>>(async () => 1);

const fakeClient = {
  set: mockSet,
  eval: mockEval,
} as unknown as typeof cacheClient;

afterEach(() => {
  mockSet.mockReset();
  mockEval.mockReset();
  mockSet.mockImplementation(async () => "OK");
  mockEval.mockImplementation(async () => 1);
});

const OCCURRENCE = new Date("2026-12-14T15:00:00.000Z");

describe("claimCronOccurrence", () => {
  it("claims an occurrence by workflow and scheduled time, with a long expiry", async () => {
    expect(await claimCronOccurrence("wf-1", OCCURRENCE, fakeClient)).toBe(
      true,
    );
    expect(mockSet).toHaveBeenCalledTimes(1);

    const [key, , exFlag, ttl, nxFlag] = mockSet.mock.calls[0] as unknown as [
      string,
      string,
      string,
      number,
      string,
    ];
    expect(key).toBe(`vortex:cron:fired:wf-1:${OCCURRENCE.getTime()}`);
    expect(exFlag).toBe("EX");
    expect(ttl).toBeGreaterThanOrEqual(3600);
    expect(nxFlag).toBe("NX");
    // never released: the claim must outlive every instance's check
    expect(mockEval).not.toHaveBeenCalled();
  });

  it("refuses an occurrence another instance already claimed", async () => {
    mockSet.mockImplementation(async () => null);
    expect(await claimCronOccurrence("wf-2", OCCURRENCE, fakeClient)).toBe(
      false,
    );
  });

  it("refuses on a cache error rather than risk a duplicate run", async () => {
    mockSet.mockImplementation(async () => {
      throw new Error("connection refused");
    });
    expect(await claimCronOccurrence("wf-3", OCCURRENCE, fakeClient)).toBe(
      false,
    );
  });

  it("lets exactly one of two instances run the same occurrence", async () => {
    // NX: the first SET wins, the second finds the key
    let calls = 0;
    mockSet.mockImplementation(async () => {
      calls++;
      return calls === 1 ? "OK" : null;
    });

    const claims = await Promise.all([
      claimCronOccurrence("wf-123", OCCURRENCE, fakeClient),
      claimCronOccurrence("wf-123", OCCURRENCE, fakeClient),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it("claims different workflows and different occurrences separately", async () => {
    const next = new Date(OCCURRENCE.getTime() + 86_400_000);
    await claimCronOccurrence("wf-aaa", OCCURRENCE, fakeClient);
    await claimCronOccurrence("wf-bbb", OCCURRENCE, fakeClient);
    await claimCronOccurrence("wf-aaa", next, fakeClient);

    const keys = mockSet.mock.calls.map(
      (call) => (call as unknown as [string])[0],
    );
    expect(new Set(keys).size).toBe(3);
  });

  it("always claims without a cache (single instance)", async () => {
    expect(await claimCronOccurrence("wf-4", OCCURRENCE, null)).toBe(true);
  });
});
