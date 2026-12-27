import { describe, expect, it } from "bun:test";

import { cronWorkflows } from "../lib/db/seeds/cronWorkflows.seed";
import { eventWorkflows } from "../lib/db/seeds/eventWorkflows.seed";

/**
 * Every seeded system workflow runs in the platform organization, and its code
 * steps call Herald, Gatekeeper and other services with `fetch`. Only the
 * worker's in-process `native` sandbox provides that. Any other sandbox lands
 * in the WASM isolate, which has no `fetch` and cannot start under Bun, so a
 * seeded code step that does not ask for `native` never runs. Crystal's
 * receipt emails and gatekeeper-email-send asked for the legacy `"worker"`
 * sandbox and failed this way
 */

type SeededWorkflow = {
  name: string;
  definition: unknown;
};

const codeSteps = (workflow: SeededWorkflow) =>
  (
    (workflow.definition as { steps: Array<Record<string, unknown>> }).steps ??
    []
  ).filter((step) => step.type === "code") as Array<{
    id: string;
    code: { sandbox?: string };
  }>;

const seeded = [
  ...(eventWorkflows as SeededWorkflow[]),
  ...(cronWorkflows() as SeededWorkflow[]),
];

describe("seeded workflow code steps", () => {
  it("covers the workflows that send email from code steps", () => {
    const names = seeded.map((w) => w.name);
    expect(names).toContain("gatekeeper-email-send");
    expect(names).toContain("crystal-donation-received");
  });

  for (const workflow of seeded) {
    const steps = codeSteps(workflow);
    if (steps.length === 0) continue;

    it(`${workflow.name} runs every code step in the native sandbox`, () => {
      for (const step of steps) {
        expect({ step: step.id, sandbox: step.code.sandbox }).toEqual({
          step: step.id,
          sandbox: "native",
        });
      }
    });
  }
});
