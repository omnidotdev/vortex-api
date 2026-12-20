/**
 * Save-time duration tests.
 *
 * The worker reads a step's duration (a collect step's timeout, a race's
 * timeout, ...) as a number with an optional ms, s, m, or h unit, and refuses
 * anything else when the step runs. A workflow saved with "1d" used to run
 * with a 1 second timeout instead, so every save path now refuses it up front
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  findInvalidDurations,
  invalidDurationError,
  validateWorkflowDurations,
} from "lib/validation/durations";

const collect = (timeout: unknown) => ({
  id: "wait",
  type: "collect",
  name: "Wait for payment",
  collect: {
    events: [{ name: "paid", sourcePattern: "*", typePattern: "order.paid" }],
    correlationKey: "orderId",
    timeout,
  },
});

const withSteps = (...steps: unknown[]) => ({ version: "1.0", steps });

describe("findInvalidDurations", () => {
  it("accepts ms, s, m, h, and a bare number of milliseconds", () => {
    for (const timeout of ["500ms", "30s", "5m", "2h", "1.5h", "250", "10 S"]) {
      expect(findInvalidDurations(withSteps(collect(timeout)))).toEqual([]);
    }
  });

  it("accepts a collect step with no timeout, which defaults to 5m", () => {
    expect(findInvalidDurations(withSteps(collect(undefined)))).toEqual([]);
    expect(
      findInvalidDurations({
        nodes: [{ id: "n1", type: "collectNode", data: { timeout: "" } }],
      }),
    ).toEqual([]);
  });

  it("refuses an unknown unit and a value that is not text", () => {
    expect(findInvalidDurations(withSteps(collect("1d")))).toEqual([
      'Wait for payment timeout "1d"',
    ]);
    expect(findInvalidDurations(withSteps(collect("soon")))).toHaveLength(1);
    expect(findInvalidDurations(withSteps(collect(300)))).toHaveLength(1);
  });

  it("checks race, state wait, and try/catch durations", () => {
    expect(
      findInvalidDurations(
        withSteps(
          { id: "r", type: "race", race: { timeout: "1w" } },
          { id: "s", type: "state_wait", stateWait: { timeout: "2d" } },
          { id: "t", type: "try_catch", tryCatch: { retryDelay: "1y" } },
        ),
      ),
    ).toEqual(['r timeout "1w"', 's timeout "2d"', 't retry delay "1y"']);
  });

  it("refuses a state wait with no timeout, which the worker has no default for", () => {
    const stateWait = (timeout?: unknown) => ({
      id: "s",
      type: "state_wait",
      stateWait: { key: "k", condition: "exists", timeout },
    });

    expect(findInvalidDurations(withSteps(stateWait("")))).toEqual([
      "s timeout is missing",
    ]);
    expect(findInvalidDurations(withSteps(stateWait()))).toEqual([
      "s timeout is missing",
    ]);
    expect(findInvalidDurations(withSteps(stateWait("30s")))).toEqual([]);
  });

  it("checks editor collect nodes, nested steps, and deep definitions", () => {
    expect(
      findInvalidDurations({
        nodes: [
          {
            id: "n1",
            type: "collectNode",
            data: { label: "Collect", timeout: "3d" },
          },
        ],
      }),
    ).toEqual(['Collect timeout "3d"']);

    let nested: unknown = collect("1d");
    for (let i = 0; i < 100_000; i++) nested = { steps: [nested] };
    expect(findInvalidDurations(nested)).toHaveLength(1);
  });
});

describe("validateWorkflowDurations", () => {
  it("names the bad duration and the units that work", () => {
    const error = invalidDurationError(withSteps(collect("1d")));
    expect(error).toContain('"1d"');
    expect(error).toContain("ms, s, m, or h");
    expect(() => validateWorkflowDurations(withSteps(collect("1d")))).toThrow(
      /ms, s, m, or h/,
    );
  });

  it("allows a definition whose durations are valid", () => {
    expect(invalidDurationError(withSteps(collect("5m")))).toBeNull();
    expect(() =>
      validateWorkflowDurations(withSteps(collect("5m"))),
    ).not.toThrow();
  });
});

describe("every workflow save path checks durations", () => {
  const read = (path: string) =>
    readFileSync(join(import.meta.dirname, "..", path), "utf-8");

  it("GraphQL createWorkflow and updateWorkflow", () => {
    const source = read("lib/graphql/plugins/authorization/Workflow.plugin.ts");
    const createBranch = source
      .split('scope === "create"')[1]
      ?.split("} else")[0];
    expect(createBranch).toContain("validateWorkflowDurations(");

    const updateWrapper = source.split("const validateUpdatePermissions")[1];
    expect(updateWrapper).toContain("validateWorkflowDurations(");
  });

  it("REST upsert and clone", () => {
    const source = read("api.ts");
    const upsert = source
      .split('"/workflows/:name"')[1]
      ?.split(".insert(workflowTable)")[0];
    expect(upsert).toContain("invalidDurationError(");
    expect(upsert?.indexOf("invalidDurationError(")).toBeLessThan(
      upsert?.indexOf(".update(workflowTable)") ?? -1,
    );

    const clone = source
      .split('"/workflows/:workflowId/clone"')[1]
      ?.split(".insert(workflowTable)")[0];
    expect(clone).toContain("invalidDurationError(");
  });

  it("REST version revert", () => {
    const source = read("routes/versions.ts");
    const revert = source.split(".update(workflowTable)")[0];
    expect(revert).toContain("invalidDurationError(");
  });
});
