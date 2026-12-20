/**
 * Inbound email reaches every workspace's workflows through one shared
 * endpoint, so delivery must follow the recipient address: a trigger with no
 * address, another workspace's address, or an address two workspaces both
 * name must never pull in a message
 */

import { describe, expect, it } from "bun:test";

import { parseAddresses, selectEmailWorkflows } from "lib/email/inboundRouting";

interface TestWorkflow {
  id: string;
  organizationId: string;
  definition: unknown;
  isActive: boolean;
}

const emailWorkflow = (
  id: string,
  organizationId: string,
  config: Record<string, unknown>,
  triggerExtras: Record<string, unknown> = {},
  isActive = true,
): TestWorkflow => ({
  id,
  organizationId,
  isActive,
  definition: {
    steps: [
      {
        id: "trigger",
        type: "trigger",
        trigger: { type: "email", config, ...triggerExtras },
      },
      { id: "next", type: "log" },
    ],
  },
});

const email = (to: string | string[], overrides = {}) => ({
  from: "sender@example.com",
  to,
  subject: "Invoice 42",
  ...overrides,
});

const ids = (workflows: TestWorkflow[]) => workflows.map((w) => w.id).sort();

describe("selectEmailWorkflows", () => {
  it("delivers mail only to the workspace whose trigger names the recipient", () => {
    const workflows = [
      emailWorkflow("a", "org-a", { address: "a@inbound.test" }),
      emailWorkflow("b", "org-b", { address: "b@inbound.test" }),
    ];

    const { matched } = selectEmailWorkflows(
      workflows,
      email("a@inbound.test"),
    );

    expect(ids(matched)).toEqual(["a"]);
  });

  it("never delivers to a trigger with no address", () => {
    const workflows = [
      emailWorkflow("a", "org-a", { address: "a@inbound.test" }),
      emailWorkflow("catch-all", "org-b", {}),
      emailWorkflow("blank", "org-b", { address: "" }),
    ];

    expect(
      ids(selectEmailWorkflows(workflows, email("a@inbound.test")).matched),
    ).toEqual(["a"]);
    // Mail no trigger names goes nowhere, not to the address-less ones
    expect(
      selectEmailWorkflows(workflows, email("nobody@inbound.test")).matched,
    ).toEqual([]);
  });

  it("delivers nowhere when two workspaces name the same address", () => {
    const workflows = [
      emailWorkflow("a", "org-a", { address: "shared@inbound.test" }),
      emailWorkflow("b", "org-b", { address: "Shared@Inbound.test" }),
      emailWorkflow("c", "org-c", { address: "c@inbound.test" }),
    ];

    const result = selectEmailWorkflows(
      workflows,
      email("shared@inbound.test, c@inbound.test"),
    );

    expect(ids(result.matched)).toEqual(["c"]);
    expect(result.contested).toEqual(["shared@inbound.test"]);
  });

  it("a paused workflow keeps its address claimed and receives nothing", () => {
    const workflows = [
      emailWorkflow(
        "paused",
        "org-a",
        { address: "a@inbound.test" },
        {},
        false,
      ),
      emailWorkflow("b", "org-b", { address: "a@inbound.test" }),
    ];

    const result = selectEmailWorkflows(workflows, email("a@inbound.test"));

    expect(result.matched).toEqual([]);
    expect(result.contested).toEqual(["a@inbound.test"]);
    expect(
      selectEmailWorkflows(
        [workflows[0] as TestWorkflow],
        email("a@inbound.test"),
      ).matched,
    ).toEqual([]);
  });

  it("delivers to every workflow of one workspace that names the address", () => {
    const workflows = [
      emailWorkflow("a1", "org-a", { address: "a@inbound.test" }),
      emailWorkflow("a2", "org-a", { address: "a@inbound.test" }),
    ];

    expect(
      ids(selectEmailWorkflows(workflows, email("a@inbound.test")).matched),
    ).toEqual(["a1", "a2"]);
  });

  it("decides ownership before sender and subject filters run", () => {
    // org-b's filter would reject this message, but org-b still claims the
    // address, so org-a must not end up as its sole owner
    const workflows = [
      emailWorkflow("a", "org-a", { address: "shared@inbound.test" }),
      emailWorkflow("b", "org-b", {
        address: "shared@inbound.test",
        filters: { from: "*@other.test" },
      }),
    ];

    expect(
      selectEmailWorkflows(workflows, email("shared@inbound.test")).matched,
    ).toEqual([]);
  });

  it("matches addresses case-insensitively and inside display names", () => {
    const workflows = [
      emailWorkflow("a", "org-a", { address: "Orders@Inbound.test" }),
    ];

    expect(
      ids(
        selectEmailWorkflows(
          workflows,
          email(["Orders Desk <orders@inbound.TEST>"]),
        ).matched,
      ),
    ).toEqual(["a"]);
  });

  it("reads an address set on the trigger itself", () => {
    const workflows = [
      emailWorkflow("a", "org-a", {}, { address: "a@inbound.test" }),
    ];

    expect(
      ids(selectEmailWorkflows(workflows, email("a@inbound.test")).matched),
    ).toEqual(["a"]);
  });

  it("still applies sender and subject filters", () => {
    const workflows = [
      emailWorkflow("from", "org-a", {
        address: "a@inbound.test",
        filters: { from: "*@stripe.com" },
      }),
      emailWorkflow("subject", "org-a", {
        address: "a@inbound.test",
        filters: { subject: "Invoice*" },
      }),
    ];

    expect(
      ids(selectEmailWorkflows(workflows, email("a@inbound.test")).matched),
    ).toEqual(["subject"]);
  });

  it("matches the from filter against the sender address, not the raw header", () => {
    const workflows = [
      emailWorkflow("from", "org-a", {
        address: "a@inbound.test",
        filters: { from: "*@example.com" },
      }),
    ];
    const matches = (from: string | string[]) =>
      ids(
        selectEmailWorkflows(workflows, email("a@inbound.test", { from }))
          .matched,
      );

    // Bare address
    expect(matches("billing@example.com")).toEqual(["from"]);
    // Display name and angle brackets
    expect(matches("Example <billing@example.com>")).toEqual(["from"]);
    expect(matches('"Example Billing" <billing@example.com>')).toEqual([
      "from",
    ]);
    // Case
    expect(matches("Example <Billing@EXAMPLE.com>")).toEqual(["from"]);
    // Several addresses, in one header or as an array: any one matches
    expect(
      matches("Other <x@other.test>, Example <billing@example.com>"),
    ).toEqual(["from"]);
    expect(matches(["x@other.test", "billing@example.com"])).toEqual(["from"]);
  });

  it("does not let a display name satisfy the from filter", () => {
    const workflows = [
      emailWorkflow("from", "org-a", {
        address: "a@inbound.test",
        filters: { from: "*@example.com" },
      }),
    ];
    const matches = (from: string) =>
      selectEmailWorkflows(workflows, email("a@inbound.test", { from }))
        .matched;

    expect(matches("billing@example.com <x@other.test>")).toEqual([]);
    expect(matches('"billing@example.com" <x@other.test>')).toEqual([]);
    expect(matches('"a@example.com, b" <x@other.test>')).toEqual([]);
    expect(matches("Example Billing")).toEqual([]);
  });

  it("ignores workflows without an email trigger", () => {
    const workflows: TestWorkflow[] = [
      {
        id: "webhook",
        organizationId: "org-a",
        isActive: true,
        definition: {
          steps: [{ type: "trigger", trigger: { type: "webhook" } }],
        },
      },
      {
        id: "empty",
        organizationId: "org-a",
        isActive: true,
        definition: null,
      },
    ];

    expect(
      selectEmailWorkflows(workflows, email("a@inbound.test")).matched,
    ).toEqual([]);
  });
});

describe("parseAddresses", () => {
  it("splits, unwraps and lowercases address lists", () => {
    expect(
      parseAddresses("A <a@x.test>, b@X.test ,not-an-address, a@x.test"),
    ).toEqual(["a@x.test", "b@x.test"]);
  });

  it("keeps commas inside quoted display names and comments", () => {
    expect(
      parseAddresses('"Doe, Jane" <jane@x.test>, b@x.test (Bee, B)'),
    ).toEqual(["jane@x.test", "b@x.test"]);
  });

  it("never reads an address out of a display name", () => {
    expect(parseAddresses('"a@y.test, z" <real@x.test>')).toEqual([
      "real@x.test",
    ]);
  });
});
