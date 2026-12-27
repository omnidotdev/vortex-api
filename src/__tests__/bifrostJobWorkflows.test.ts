/**
 * Seeded Bifrost job workflows: Vortex owns the schedule, Bifrost the logic.
 * These run the seeded step source the way the worker's in-process sandbox
 * does, against a fake Bifrost, so the call and retries asserted here are what
 * production does, including the polled market pulse that follows a long job
 * to its end
 */

import { describe, expect, it } from "bun:test";

import {
  BIFROST_POLL,
  BIFROST_POLL_TIMEOUT_MS,
  cronWorkflows,
} from "lib/db/seeds/cronWorkflows.seed";
import { cronTimeZone } from "lib/triggers/cronSchedule";

type Step = {
  id: string;
  type: string;
  code?: { sandbox: string; inputs: Record<string, string>; source: string };
};

type Json = Record<string, unknown>;

const stepOf = (name: string) => {
  const workflow = cronWorkflows().find((w) => w.name === name);
  const step = (workflow?.definition.steps as Step[] | undefined)?.find(
    (s) => s.id === "run-job",
  );
  return { workflow, step };
};

const { workflow, step: jobStep } = stepOf("bifrost-reminders-digest");

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

const BIFROST = "https://bifrost.test/";
const KEY = "jobs-key-for-tests";

/** A scripted answer: a status, a network failure, or a 200 with this body */
type Answer = number | "network" | Json;

/** Run a job step with a scripted list of responses */
const runJob = async (
  responses: Answer[],
  input: Json = { bifrostApiUrl: BIFROST, jobsApiKey: KEY },
  source = jobStep?.code?.source ?? "",
) => {
  const calls: {
    url: string;
    auth: string | null;
    method?: string;
    body?: Json;
  }[] = [];
  const waits: number[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      auth: new Headers(init?.headers).get("authorization"),
      method: init?.method,
      body: JSON.parse(String(init?.body ?? "null")),
    });
    const next = responses[calls.length - 1] ?? 200;
    if (next === "network") throw new TypeError("fetch failed");
    const status = typeof next === "number" ? next : 200;
    const body =
      typeof next === "number" ? { status: "sent", emailed: 1 } : next;
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };
  // the step waits between attempts; record the waits instead
  const setTimeout = (resolve: () => void, ms: number) => {
    waits.push(ms);
    resolve();
  };
  const fn = new AsyncFunction(
    "input",
    "fetch",
    "setTimeout",
    `"use strict";\n${source}`,
  );
  try {
    const output = await fn(input, fetch, setTimeout);
    return { output, error: null, calls, waits };
  } catch (err) {
    return { output: null, error: (err as Error).message, calls, waits };
  }
};

describe("seeded cron workflows", () => {
  // The worker follows `edges` from the trigger and ignores a step's `next`,
  // so a definition without edges runs its trigger alone and reports success
  it.each(cronWorkflows().map((w) => [w.name, w] as const))(
    "%s runs every step, following edges from the trigger",
    (_name, wf) => {
      const { edges, steps } = wf.definition as {
        edges: { source: string; target: string }[];
        steps: Step[];
      };
      const visited: string[] = [];
      let current = steps.find((s) => s.type === "trigger")?.id;
      while (current && !visited.includes(current)) {
        visited.push(current);
        const from = current;
        current = edges.find((e) => e.source === from)?.target;
      }

      expect(visited).toEqual(["trigger", "run-job", "end"]);
      expect(visited).toEqual(steps.map((s) => s.id));
    },
  );
});

describe("bifrost-reminders-digest", () => {
  it("is seeded daily at 9am Chicago time", () => {
    expect(workflow?.cronExpression).toBe("0 9 * * *");
    expect(cronTimeZone(workflow?.definition)).toBe("America/Chicago");
  });

  it("reads its endpoint and key from the platform template env, with the key redacted in logs", () => {
    expect(jobStep?.code?.sandbox).toBe("native");
    expect(jobStep?.code?.inputs).toEqual({
      bifrostApiUrl: "{{ env.BIFROST_API_URL }}",
      jobsApiKey: "{{ env.BIFROST_JOBS_KEY }}",
    });
    // the worker's step log redacts inputs whose names match /apikey/i
    expect(Object.keys(jobStep?.code?.inputs ?? {})).toContainEqual(
      expect.stringMatching(/apikey/i),
    );
    expect(JSON.stringify(workflow?.definition)).not.toContain(KEY);
  });

  it("posts the job with the key and returns its result", async () => {
    const { output, calls } = await runJob([200]);
    expect(output).toEqual({ status: "sent", emailed: 1 });
    expect(calls).toEqual([
      {
        url: "https://bifrost.test/webhooks/jobs/reminders-digest",
        auth: `Bearer ${KEY}`,
        method: "POST",
        body: {},
      },
    ]);
  });

  it("retries a network error or 5xx, then succeeds", async () => {
    const { output, calls, waits } = await runJob(["network", 503, 200]);
    expect(output).toEqual({ status: "sent", emailed: 1 });
    expect(calls).toHaveLength(3);
    expect(waits).toEqual([10_000, 20_000]);
  });

  it("fails the run after three failed attempts, naming only the status", async () => {
    const { error, calls } = await runJob([500, 500, 500]);
    expect(calls).toHaveLength(3);
    expect(error).toBe("[bifrost-reminders-digest] job failed: status 500");
    expect(error).not.toContain(KEY);
  });

  it("never retries a refused key", async () => {
    const { error, calls } = await runJob([401]);
    expect(calls).toHaveLength(1);
    expect(error).toBe("[bifrost-reminders-digest] job failed: status 401");
  });

  it("fails without calling out when Bifrost is not configured", async () => {
    const { error, calls } = await runJob([200], {
      bifrostApiUrl: "",
      jobsApiKey: "",
    });
    expect(calls).toHaveLength(0);
    expect(error).toContain("not configured");
  });
});

describe("bifrost-market-pulse", () => {
  const { workflow: pulse, step } = stepOf("bifrost-market-pulse");
  const run = (responses: Answer[]) =>
    runJob(responses, undefined, step?.code?.source ?? "");

  it("is seeded monthly on the 1st at 9am Chicago time, within the worker's run limit", () => {
    expect(pulse?.cronExpression).toBe("0 9 1 * *");
    expect(cronTimeZone(pulse?.definition)).toBe("America/Chicago");
    expect(step?.code?.sandbox).toBe("native");
    expect(step?.code?.inputs).toEqual({
      bifrostApiUrl: "{{ env.BIFROST_API_URL }}",
      jobsApiKey: "{{ env.BIFROST_JOBS_KEY }}",
    });
    expect(BIFROST_POLL_TIMEOUT_MS).toBeLessThan(30 * 60_000);
    expect(BIFROST_POLL.intervalMs * BIFROST_POLL.maxPolls).toBeLessThan(
      BIFROST_POLL_TIMEOUT_MS,
    );
  });

  it("posts one run key until the job is done, and returns its result", async () => {
    const done = { done: true, ok: true, status: "complete", summary: ["s"] };
    const { output, calls, waits } = await run([
      { done: false, ok: true, status: "running" },
      503,
      { done: false, ok: true, status: "running" },
      done,
    ]);
    expect(output).toEqual(done);
    expect(calls.map((c) => c.url)).toEqual(
      Array(4).fill("https://bifrost.test/webhooks/jobs/market-pulse"),
    );
    const keys = new Set(calls.map((c) => c.body?.runKey));
    expect(keys.size).toBe(1);
    expect([...keys][0]).toMatch(/^[A-Za-z0-9_-]{1,100}$/);
    // a poll wait, a retry wait after the 503, then a poll wait
    expect(waits).toEqual([
      BIFROST_POLL.intervalMs,
      10_000,
      BIFROST_POLL.intervalMs,
    ]);
  });

  it("fails the run with the job's own reason", async () => {
    const { error } = await run([
      {
        done: true,
        ok: false,
        status: "failed",
        error: "The run failed unexpectedly",
      },
    ]);
    expect(error).toBe("[bifrost-market-pulse] The run failed unexpectedly");
  });

  it("gives up once the poll window is spent", async () => {
    const running = { done: false, ok: true, status: "running" };
    const { error, calls } = await run(
      Array(BIFROST_POLL.maxPolls).fill(running),
    );
    expect(calls).toHaveLength(BIFROST_POLL.maxPolls);
    expect(error).toBe(
      "[bifrost-market-pulse] job still running after 25 minutes",
    );
  });

  it("fails after a refused key without polling", async () => {
    const { error, calls } = await run([401]);
    expect(calls).toHaveLength(1);
    expect(error).toBe("[bifrost-market-pulse] job failed: status 401");
    expect(error).not.toContain(KEY);
  });
});
