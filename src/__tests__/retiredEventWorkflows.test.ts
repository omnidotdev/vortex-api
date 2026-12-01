import { describe, expect, test } from "bun:test";

import {
  RETIRED_EVENT_WORKFLOWS,
  eventWorkflows,
} from "lib/db/seeds/eventWorkflows.seed";

describe("retired event workflows", () => {
  test("are no longer seeded", () => {
    const seeded = new Set(eventWorkflows.map((wf) => wf.name));
    for (const name of RETIRED_EVENT_WORKFLOWS) {
      expect(seeded.has(name)).toBe(false);
    }
  });

  test("include the Gatekeeper user to Mantle copy", () => {
    expect(RETIRED_EVENT_WORKFLOWS).toContain("gatekeeper-user-to-mantle");
  });
});
