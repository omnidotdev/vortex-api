/**
 * Runs parked on a collect step (`waiting`).
 *
 * The worker keeps a waiting run's saved state in Valkey and records the
 * collect's deadline on the run. The reaper fails a run still waiting well
 * past that deadline, or whose saved state is gone, so no run is left waiting
 * forever. Cancelling a waiting run clears its saved state, so a late resume
 * finds nothing to continue
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CANCELLABLE_RUN_STATUSES,
  cancelRun,
  collectCheckpointKey,
  reapWaitingRuns,
} from "lib/workflows/waitingRuns";

import type { WaitingRun, WaitingRunCutoffs } from "lib/workflows/waitingRuns";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const MINUTE = 60_000;
const GRACE_MS = 15 * MINUTE;
const STALE_MS = 60 * MINUTE;

const iso = (ms: number) => new Date(ms).toISOString();

const waiting = (overrides: Partial<WaitingRun> = {}): WaitingRun => ({
  id: "run-1",
  waitingStepId: "wait-for-payment",
  waitingUntil: iso(NOW + 5 * MINUTE),
  startedAt: iso(NOW - MINUTE),
  ...overrides,
});

/** Reaper deps over in-memory runs and saved states */
const reaperDeps = (
  runs: WaitingRun[],
  saved: Set<string> | null = new Set(
    runs.map((r) => collectCheckpointKey(r.id, r.waitingStepId ?? "")),
  ),
) => {
  const failed = new Map<string, string>();
  const cleared: string[] = [];
  const closed: string[] = [];
  const cutoffs: WaitingRunCutoffs[] = [];
  return {
    failed,
    cleared,
    closed,
    cutoffs,
    deps: {
      now: () => NOW,
      // Filters like the query: past the deadline, or past the stale
      // threshold when no deadline was recorded
      listDue: async (due: WaitingRunCutoffs) => {
        cutoffs.push(due);
        return runs.filter((r) =>
          r.waitingUntil
            ? Date.parse(r.waitingUntil) <= due.deadlineBefore
            : r.startedAt !== null &&
              Date.parse(r.startedAt) <= due.startedBefore,
        );
      },
      listWaiting: async () => runs,
      checkpointExists: async (runId: string, stepId: string) =>
        saved ? saved.has(collectCheckpointKey(runId, stepId)) : null,
      failWaiting: async (runId: string, error: string) => {
        failed.set(runId, error);
        return true;
      },
      clearCheckpoint: async (runId: string, stepId: string) => {
        cleared.push(collectCheckpointKey(runId, stepId));
      },
      closeWaitingStep: async (runId: string, stepId: string) => {
        closed.push(`${runId}:${stepId}`);
      },
    },
  };
};

const options = { graceMs: GRACE_MS, staleMs: STALE_MS };

describe("collectCheckpointKey", () => {
  it("matches the worker's key, both parts URI-encoded", () => {
    expect(collectCheckpointKey("run-1", "wait:for payment")).toBe(
      "vortex:collect-run:run-1:wait%3Afor%20payment",
    );
  });
});

describe("reapWaitingRuns", () => {
  it("leaves a run that is still within its deadline and grace", async () => {
    const { deps, failed } = reaperDeps([
      waiting(),
      waiting({ id: "run-2", waitingUntil: iso(NOW - GRACE_MS + MINUTE) }),
    ]);

    expect(await reapWaitingRuns(deps, options)).toEqual([]);
    expect(failed.size).toBe(0);
  });

  it("fails a run still waiting past its deadline plus the grace period", async () => {
    const { deps, failed, cleared, closed } = reaperDeps([
      waiting({ waitingUntil: iso(NOW - GRACE_MS - MINUTE) }),
    ]);

    expect(await reapWaitingRuns(deps, options)).toEqual(["run-1"]);
    expect(failed.get("run-1")).toMatch(/timed out/i);
    // Its collect step no longer shows as running
    expect(closed).toEqual(["run-1:wait-for-payment"]);
    // A late resume then finds nothing to continue
    expect(cleared).toEqual([
      collectCheckpointKey("run-1", "wait-for-payment"),
    ]);
  });

  it("fails a run whose saved state is gone, even before its deadline", async () => {
    const { deps, failed } = reaperDeps([waiting()], new Set());

    expect(await reapWaitingRuns(deps, options)).toEqual(["run-1"]);
    expect(failed.get("run-1")).toMatch(/could not resume/i);
  });

  it("finds due runs by their deadline, not among the oldest waiting runs", async () => {
    const due = waiting({
      id: "run-due",
      waitingUntil: iso(NOW - GRACE_MS - MINUTE),
      startedAt: iso(NOW - 30 * MINUTE),
    });
    // Saved state cannot be checked, so only the deadline fails a run
    const { deps, cutoffs } = reaperDeps([due], null);

    expect(
      await reapWaitingRuns(
        // The state check batch is full of runs that started earlier
        {
          ...deps,
          listWaiting: async () =>
            Array.from({ length: 500 }, (_, i) =>
              waiting({ id: `run-old-${i}`, startedAt: iso(NOW - STALE_MS) }),
            ),
        },
        options,
      ),
    ).toEqual(["run-due"]);
    expect(cutoffs).toEqual([
      { deadlineBefore: NOW - GRACE_MS, startedBefore: NOW - STALE_MS },
    ]);
  });

  it("checks a due run once even when both lists return it", async () => {
    const { deps, failed } = reaperDeps([
      waiting({ waitingUntil: iso(NOW - GRACE_MS - MINUTE) }),
    ]);
    let fails = 0;

    await reapWaitingRuns(
      {
        ...deps,
        failWaiting: async (runId, error) => {
          fails++;
          failed.set(runId, error);
          return true;
        },
      },
      options,
    );
    expect(fails).toBe(1);
  });

  it("does not fail a run when its saved state cannot be checked", async () => {
    const { deps, failed } = reaperDeps([waiting()], null);

    expect(await reapWaitingRuns(deps, options)).toEqual([]);
    expect(failed.size).toBe(0);
  });

  it("fails a run with no deadline once it is past the stale threshold", async () => {
    const { deps, failed } = reaperDeps([
      waiting({
        waitingUntil: null,
        waitingStepId: null,
        startedAt: iso(NOW - STALE_MS - MINUTE),
      }),
      waiting({
        id: "run-2",
        waitingUntil: null,
        waitingStepId: null,
        startedAt: iso(NOW - MINUTE),
      }),
    ]);

    expect(await reapWaitingRuns(deps, options)).toEqual(["run-1"]);
    expect(failed.has("run-2")).toBe(false);
  });

  it("skips a run that left waiting before it could be failed", async () => {
    const { deps } = reaperDeps([
      waiting({ waitingUntil: iso(NOW - GRACE_MS - MINUTE) }),
    ]);

    expect(
      await reapWaitingRuns(
        { ...deps, failWaiting: async () => false },
        options,
      ),
    ).toEqual([]);
  });

  it("keeps reaping the other runs when one check fails", async () => {
    const { deps, failed } = reaperDeps(
      [waiting(), waiting({ id: "run-2" })],
      new Set(),
    );

    const reaped = await reapWaitingRuns(
      {
        ...deps,
        checkpointExists: async (runId) => {
          if (runId === "run-1") throw new Error("cache reset");
          return false;
        },
      },
      options,
    );

    expect(reaped).toEqual(["run-2"]);
    expect(failed.has("run-1")).toBe(false);
  });
});

describe("cancelRun", () => {
  /** `waitingStepId` is the step the run waited on when it was cancelled */
  const cancelDeps = (
    markCancelled = true,
    waitingStepId: string | null = "wait-for-payment",
  ) => {
    const cancelled: string[] = [];
    const cleared: string[] = [];
    const closed: string[] = [];
    return {
      cancelled,
      cleared,
      closed,
      deps: {
        markCancelled: async (runId: string) => {
          if (!markCancelled) return null;
          cancelled.push(runId);
          return { waitingStepId };
        },
        clearCheckpoint: async (runId: string, stepId: string) => {
          cleared.push(collectCheckpointKey(runId, stepId));
        },
        closeWaitingStep: async (runId: string, stepId: string) => {
          closed.push(`${runId}:${stepId}`);
        },
      },
    };
  };

  it("cancels running, pending, and waiting runs", () => {
    expect([...CANCELLABLE_RUN_STATUSES]).toEqual([
      "running",
      "pending",
      "waiting",
    ]);
  });

  it("cancels a waiting run, clears its saved state, and closes its step", async () => {
    const { deps, cancelled, cleared, closed } = cancelDeps();

    expect(await cancelRun({ id: "run-1", status: "waiting" }, deps)).toBe(
      "cancelled",
    );
    expect(cancelled).toEqual(["run-1"]);
    expect(cleared).toEqual([
      collectCheckpointKey("run-1", "wait-for-payment"),
    ]);
    expect(closed).toEqual(["run-1:wait-for-payment"]);
  });

  it("cleans up the wait of a run that parked after it was read", async () => {
    const { deps, cleared } = cancelDeps(true, "wait-for-payment");

    // Read as running, but waiting by the time the cancel locked it
    expect(await cancelRun({ id: "run-1", status: "running" }, deps)).toBe(
      "cancelled",
    );
    expect(cleared).toEqual([
      collectCheckpointKey("run-1", "wait-for-payment"),
    ]);
  });

  it("cancels a running run without touching any saved state", async () => {
    const { deps, cleared, closed } = cancelDeps(true, null);

    expect(await cancelRun({ id: "run-1", status: "running" }, deps)).toBe(
      "cancelled",
    );
    expect(cleared).toEqual([]);
    expect(closed).toEqual([]);
  });

  it("refuses a finished run", async () => {
    const { deps, cancelled } = cancelDeps();

    for (const status of ["completed", "failed", "cancelled"]) {
      expect(await cancelRun({ id: "run-1", status }, deps)).toBe(
        "notCancellable",
      );
    }
    expect(cancelled).toEqual([]);
  });

  it("refuses a run that finished between the read and the cancel", async () => {
    const { deps, cleared } = cancelDeps(false);

    expect(await cancelRun({ id: "run-1", status: "waiting" }, deps)).toBe(
      "notCancellable",
    );
    expect(cleared).toEqual([]);
  });

  it("still cancels when the saved state cannot be cleared", async () => {
    const { deps } = cancelDeps();

    expect(
      await cancelRun(
        { id: "run-1", status: "waiting" },
        {
          ...deps,
          clearCheckpoint: async () => {
            throw new Error("cache down");
          },
        },
      ),
    ).toBe("cancelled");
  });
});

describe("waiting runs are wired in", () => {
  const read = (path: string) =>
    readFileSync(join(import.meta.dirname, "..", path), "utf-8");

  it("the cancel route cancels through cancelRun", () => {
    const cancelRoute = read("routes/runs.ts").split('"/:runId/cancel"')[1];
    expect(cancelRoute).toContain("cancelRun(");
    expect(cancelRoute).not.toContain('run.status !== "running"');
  });

  it("the stale run reaper reaps waiting runs", () => {
    expect(read("lib/triggers/reaper.ts")).toContain("reapWaitingRuns(");
  });

  it("the stale run reaper times a resumed run from its resume", () => {
    const reaper = read("lib/triggers/reaper.ts");
    expect(reaper).toMatch(
      /coalesce\(\$\{workflowRunTable\.waitingUntil\}, \$\{workflowRunTable\.startedAt\}\)/,
    );
    expect(reaper).toContain("lte(runningSince,");
  });

  it("finds due waiting runs by their deadline", () => {
    const listDue = read("lib/workflows/waitingRuns.ts")
      .split("listDue: ({")[1]
      ?.split("listWaiting:")[0];
    expect(listDue).toMatch(/lte\(\s*workflowRunTable\.waitingUntil,/);
    expect(listDue).toContain(".orderBy(asc(workflowRunTable.waitingUntil))");
  });
});
