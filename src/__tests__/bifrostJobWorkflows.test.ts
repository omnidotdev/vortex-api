/**
 * Seeded Bifrost job workflows: Vortex owns the schedule, Bifrost the logic.
 * These run the seeded step source the way the worker's in-process sandbox
 * does, against a fake Bifrost, so the call and retries asserted here are what
 * production does
 */

import { describe, expect, it } from "bun:test";

import { cronWorkflows } from "lib/db/seeds/cronWorkflows.seed";
import { cronTimeZone } from "lib/triggers/cronSchedule";

type Step = {
  id: string;
  type: string;
  code?: { sandbox: string; inputs: Record<string, string>; source: string };
};

type Json = Record<string, unknown>;

const workflow = cronWorkflows().find(
  (w) => w.name === "bifrost-reminders-digest",
);
const jobStep = (workflow?.definition.steps as Step[] | undefined)?.find(
  (s) => s.id === "run-job",
);

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

const BIFROST = "https://bifrost.test/";
const KEY = "jobs-key-for-tests";

/** Run the job step with a scripted list of responses */
const runJob = async (
  responses: (number | "network")[],
  input: Json = { bifrostApiUrl: BIFROST, jobsApiKey: KEY },
) => {
  const calls: { url: string; auth: string | null; method?: string }[] = [];
  const waits: number[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      auth: new Headers(init?.headers).get("authorization"),
      method: init?.method,
    });
    const next = responses[calls.length - 1] ?? 200;
    if (next === "network") throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ status: "sent", emailed: 1 }), {
      status: next,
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
    `"use strict";\n${jobStep?.code?.source ?? ""}`,
  );
  try {
    const output = await fn(input, fetch, setTimeout);
    return { output, error: null, calls, waits };
  } catch (err) {
    return { output: null, error: (err as Error).message, calls, waits };
  }
};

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
