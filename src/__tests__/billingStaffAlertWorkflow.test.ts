/**
 * billing-staff-alert-send: orphan subscription reconciler alerts for Omni
 * staff.
 *
 * A product's daily reconciler raises `<product>.billing.orphan_subscriptions_found`
 * when it finds a subscription that can still charge with no live account or
 * workspace behind it. These run the seeded step sources the way the worker's
 * in-process sandbox does, against a fake Gatekeeper and Herald, so the
 * recipients, keys, and content asserted here are what production sends
 */

import { describe, expect, it } from "bun:test";

import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";

import { seedEventSchemas } from "lib/db/seeds/eventSchema.seed";
import {
  BILLING_ALERT_MAX_ROWS,
  BILLING_COURTESY_ALERTS,
  BILLING_METERING_ALERTS,
  BILLING_STAFF_ALERTS,
  METERING_GAP_MAX_ROWS,
  eventWorkflows,
} from "lib/db/seeds/eventWorkflows.seed";

type Step = {
  id: string;
  code?: { sandbox: string; inputs: Record<string, unknown>; source: string };
};

type Json = Record<string, unknown>;

const workflow = eventWorkflows.find(
  (w) => w.name === "billing-staff-alert-send",
);

const step = (id: string) =>
  (workflow?.definition.steps as Step[] | undefined)?.find((s) => s.id === id);

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const GATEKEEPER = "https://identity.test";
const HERALD = "https://herald.test";

/** A fake Gatekeeper and Herald the step sources call */
class World {
  members = [
    { role: "owner", userId: "u-owner", email: "Owner@Omni.test" },
    { role: "member,admin", userId: "u-admin", email: "admin@omni.test" },
    { role: "member", userId: "u-member", email: "member@omni.test" },
  ];
  sendStatus?: number;
  keys = new Set<string>();
  delivered: { to: string; from: string; subject: string; html: string }[] = [];

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Json) : {};
    if (url.startsWith(`${GATEKEEPER}/api/organization/members?orgId=`)) {
      return json({
        data: this.members.map((m) => ({
          role: m.role,
          userId: m.userId,
          user: { id: m.userId, email: m.email },
        })),
      });
    }
    if (url === `${HERALD}/messages`) {
      if (this.sendStatus) return json({ code: "refused" }, this.sendStatus);
      const key = String(body.idempotencyKey);
      if (!this.keys.has(key)) {
        this.keys.add(key);
        this.delivered.push({
          to: String(body.to),
          from: String(body.from),
          subject: String(body.subject),
          html: String(body.html),
        });
      }
      return json({ id: key, status: "sent" });
    }
    return json({ error: `unexpected ${url}` }, 599);
  };

  run = async (id: string, input: Json) => {
    const fn = new AsyncFunction(
      "input",
      "trigger",
      "steps",
      "fetch",
      `"use strict";\n${step(id)?.code?.source ?? ""}`,
    );
    return (await fn(input, { data: {} }, {}, this.fetch)) as Json;
  };

  alert = async (event: Json) => {
    const { recipients } = await this.run("resolve-staff", {
      staffOrgId: "platform-org",
      workspace: "",
      gatekeeperApiUrl: GATEKEEPER,
      orgSyncServiceToken: "org-sync-token",
    });
    return this.run("send-alert", {
      event,
      recipients,
      heraldUrl: HERALD,
      heraldKey: "herald-key",
    });
  };
}

const orphanEvent = (data: Json = {}) => ({
  type: "aether.billing.orphan_subscriptions_found",
  source: "omni.aether",
  timestamp: "2026-11-30T12:00:00Z",
  data: {
    mode: "dry-run",
    checkedAt: "2026-11-30T12:00:00Z",
    checked: 9,
    orphans: 1,
    unmapped: 1,
    canceled: 0,
    errors: 0,
    subscriptions: [
      {
        subscriptionId: "sub_orphan",
        customerId: "cus_gone",
        status: "active",
        amount: 399,
        currency: "usd",
        interval: "week",
        classification: "orphan",
        reason: "workspace deleted",
        action: "reported",
      },
      {
        subscriptionId: "sub_<script>",
        customerId: "cus_unknown",
        status: "past_due",
        amount: 2000,
        currency: "usd",
        interval: "month",
        classification: "unmapped",
        reason: "no billing account",
        action: "reported",
      },
    ],
    ...data,
  },
});

describe("billing-staff-alert-send", () => {
  it("routes every product's reconciler alert under its own source, and the metering and courtesy credit alerts", () => {
    expect(workflow?.routes).toEqual(
      [
        ...BILLING_STAFF_ALERTS,
        ...BILLING_METERING_ALERTS,
        ...BILLING_COURTESY_ALERTS,
      ].map(({ type, source }) => ({
        typePattern: type,
        sourcePattern: source,
        priority: 10,
        celCondition: null,
      })),
    );
    expect(BILLING_METERING_ALERTS).toEqual([
      { type: "aether.billing.metering_gap_detected", source: "omni.aether" },
    ]);
    expect(BILLING_COURTESY_ALERTS).toEqual([
      { type: "aether.billing.courtesy_credit_checked", source: "omni.aether" },
    ]);
    expect(BILLING_STAFF_ALERTS.map((a) => a.source)).toEqual([
      "omni.aether",
      "omni.crystal",
      "omni.halo",
    ]);
  });

  it("emails the platform workspace's owners and admins only", async () => {
    const world = new World();
    const result = await world.alert(orphanEvent());
    expect(result).toEqual({ sent: 2 });
    expect(world.delivered.map((d) => d.to).sort()).toEqual([
      "admin@omni.test",
      "owner@omni.test",
    ]);
    const [email] = world.delivered;
    expect(email.from).toBe("Omni Billing <billing@send.omni.dev>");
    expect(email.subject).toBe(
      "[aether] 2 subscription(s) still charging with no live owner (dry run)",
    );
    expect(email.html).toContain("sub_orphan");
    expect(email.html).toContain("3.99 USD");
    expect(email.html).toContain("dry-run mode, so nothing was canceled");
  });

  it("escapes event values in the email", async () => {
    const world = new World();
    await world.alert(orphanEvent());
    expect(world.delivered[0].html).not.toContain("<script>");
    expect(world.delivered[0].html).toContain("sub_&lt;script&gt;");
  });

  it("says when enforce mode canceled the orphans", async () => {
    const world = new World();
    await world.alert(orphanEvent({ mode: "enforce", canceled: 1 }));
    expect(world.delivered[0].subject).not.toContain("dry run");
    expect(world.delivered[0].html).toContain("enforce mode");
  });

  it("sends one email a recipient a day per mode, however often it runs", async () => {
    const world = new World();
    await world.alert(orphanEvent());
    await world.alert(orphanEvent());
    expect(world.delivered).toHaveLength(2);
    await world.alert(orphanEvent({ mode: "enforce" }));
    expect(world.delivered).toHaveLength(4);
  });

  it("lists at most the row cap and says the rest are in the logs", async () => {
    const world = new World();
    const many = Array.from({ length: BILLING_ALERT_MAX_ROWS + 5 }, (_, i) => ({
      subscriptionId: `sub_${i}`,
      classification: "orphan",
      action: "reported",
    }));
    await world.alert(
      orphanEvent({ orphans: many.length, unmapped: 0, subscriptions: many }),
    );
    const { html } = world.delivered[0];
    expect(html).toContain(`sub_${BILLING_ALERT_MAX_ROWS - 1}<`);
    expect(html).not.toContain(`sub_${BILLING_ALERT_MAX_ROWS}<`);
    expect(html).toContain(`Only the first ${BILLING_ALERT_MAX_ROWS}`);
  });

  it("retries the run when Herald is unavailable", async () => {
    const world = new World();
    world.sendStatus = 503;
    await expect(world.alert(orphanEvent())).rejects.toThrow(
      "2 sends failed, retrying",
    );
  });

  it("does not retry an address Herald refuses", async () => {
    const world = new World();
    world.sendStatus = 422;
    expect(await world.alert(orphanEvent())).toEqual({ sent: 0 });
  });

  it("registers each alert type with a PII-free payload schema", async () => {
    let rows: { name: string; source: string; payloadSchema: Json }[] = [];
    await seedEventSchemas(
      {
        insert: () => ({
          values: (values: typeof rows) => {
            rows = values;
            return { onConflictDoUpdate: async () => undefined };
          },
        }),
      },
      "platform-org",
    );
    for (const { type, source } of BILLING_STAFF_ALERTS) {
      const registered = rows.find((r) => r.name === type);
      expect(registered?.source).toBe(source);
      expect(registered?.payloadSchema).toMatchObject({
        additionalProperties: false,
      });
      if (!registered) throw new Error(`${type} is not registered`);
      const properties = registered.payloadSchema.properties as Json;
      const item = (properties.subscriptions as Json).items as Json;
      expect(Object.keys(item.properties as Json)).not.toContain("email");
    }
  });
});

const gapEvent = (data: Json = {}) => ({
  type: "aether.billing.metering_gap_detected",
  source: "omni.aether",
  timestamp: "2026-12-06T20:41:00Z",
  data: {
    billingAccountId: "ba_1",
    entityType: "organization",
    entityId: "org_1",
    appId: "fractal",
    invoiceId: "in_1",
    subscriptionId: "sub_1",
    periodStart: "2026-11-06T19:41:00.000Z",
    periodEnd: "2026-12-06T19:41:00.000Z",
    missingHours: 3,
    gaps: [
      {
        from: "2026-11-20T03:00:00.000Z",
        until: "2026-11-20T05:00:00.000Z",
        hours: 2,
      },
      {
        from: "2026-11-28T10:00:00.000Z",
        until: "2026-11-28T11:00:00.000Z",
        hours: 1,
      },
    ],
    unlistedGaps: 0,
    ...data,
  },
});

describe("metering gap alert", () => {
  it("emails staff the account, the period, and each gap", async () => {
    const world = new World();
    expect(await world.alert(gapEvent())).toEqual({ sent: 2 });
    const [email] = world.delivered;
    expect(email.from).toBe("Omni Billing <billing@send.omni.dev>");
    expect(email.subject).toBe(
      "[aether] 3 unmetered hour(s) in a billed fractal period",
    );
    expect(email.html).toContain("ba_1");
    expect(email.html).toContain("organization org_1");
    expect(email.html).toContain("in_1");
    expect(email.html).toContain("2026-11-20T03:00:00.000Z");
    expect(email.html).toContain("2026-11-28T10:00:00.000Z");
  });

  it("sends once per billed period, however often the invoice is redelivered", async () => {
    const world = new World();
    await world.alert(gapEvent());
    await world.alert(gapEvent());
    expect(world.delivered).toHaveLength(2);
    await world.alert(gapEvent({ invoiceId: "in_2" }));
    expect(world.delivered).toHaveLength(4);
  });

  it("lists at most the row cap and counts the rest", async () => {
    const world = new World();
    const gaps = Array.from({ length: METERING_GAP_MAX_ROWS + 2 }, (_, i) => ({
      from: `gap-${i}-from`,
      until: `gap-${i}-until`,
      hours: 1,
    }));
    await world.alert(gapEvent({ gaps, unlistedGaps: 3 }));
    const { html } = world.delivered[0];
    expect(html).toContain(`gap-${METERING_GAP_MAX_ROWS - 1}-from`);
    expect(html).not.toContain(`gap-${METERING_GAP_MAX_ROWS}-from`);
    expect(html).toContain("5 more gap(s) are not listed");
  });

  it("escapes event values in the email", async () => {
    const world = new World();
    await world.alert(gapEvent({ entityId: "<script>" }));
    expect(world.delivered[0].html).not.toContain("<script>");
    expect(world.delivered[0].html).toContain("&lt;script&gt;");
  });
});

const courtesyEvent = (data: Json = {}) => ({
  type: "aether.billing.courtesy_credit_checked",
  source: "omni.aether",
  timestamp: "2027-02-28T19:42:00Z",
  data: {
    workspace: "tovsendevelopment",
    subscriptionId: "sub_1",
    billingAccountId: "ba_1",
    invoiceId: "in_1",
    invoiceNumber: null,
    ordinal: 1,
    of: 3,
    applied: true,
    reason: null,
    amountCents: 662,
    creditCents: 662,
    computeOverageCents: 1480,
    overageLineCents: 1520,
    invoiceTotalCents: 2358,
    currency: "usd",
    periodStart: "2027-01-28T19:41:00.000Z",
    periodEnd: "2027-02-28T19:41:00.000Z",
    ...data,
  },
});

describe("courtesy credit alert", () => {
  it("emails staff which credit it is, the overage, the credit, and the total after it", async () => {
    const world = new World();
    expect(await world.alert(courtesyEvent())).toEqual({ sent: 2 });
    const [email] = world.delivered;
    expect(email.from).toBe("Omni Billing <billing@send.omni.dev>");
    expect(email.subject).toBe(
      "[aether] Courtesy credit 1 of 3 applied: $6.62 off tovsendevelopment's invoice",
    );
    expect(email.html).toContain('"Courtesy credit (1 of 3)" for -$6.62');
    expect(email.html).toContain("tovsendevelopment");
    expect(email.html).toContain("in_1 (number assigned when it finalizes)");
    expect(email.html).toContain("1 of 3");
    expect(email.html).toContain("$14.80");
    expect(email.html).toContain("$15.20");
    expect(email.html).toContain("-$6.62 (listed amount $6.62)");
    expect(email.html).toContain("$23.58");
    expect(email.html).toContain("https://dashboard.stripe.com/invoices/in_1");
  });

  it("says when a courtesy invoice got no credit, and why", async () => {
    const world = new World();
    await world.alert(
      courtesyEvent({
        ordinal: 2,
        applied: false,
        reason: "no-compute-overage",
        creditCents: 0,
        computeOverageCents: 0,
      }),
    );
    const [email] = world.delivered;
    expect(email.subject).toBe(
      "[aether] Courtesy credit 2 of 3 NOT applied for tovsendevelopment: the overage had no compute part",
    );
    expect(email.html).toContain("It still counts as 2 of 3");
    expect(email.html).toContain("none (listed amount $6.62)");
  });

  it("shows the invoice number once there is one, and unknown figures as unknown", async () => {
    const world = new World();
    await world.alert(
      courtesyEvent({ invoiceNumber: "ABC-0042", invoiceTotalCents: null }),
    );
    const { html } = world.delivered[0];
    expect(html).toContain("in_1 (ABC-0042)");
    expect(html).toContain("unknown");
  });

  it("sends once per invoice and outcome, however often the invoice is redelivered", async () => {
    const world = new World();
    await world.alert(courtesyEvent());
    await world.alert(courtesyEvent());
    expect(world.delivered).toHaveLength(2);
    await world.alert(courtesyEvent({ invoiceId: "in_2" }));
    expect(world.delivered).toHaveLength(4);
  });

  it("escapes event values in the email", async () => {
    const world = new World();
    await world.alert(courtesyEvent({ workspace: "<script>" }));
    expect(world.delivered[0].html).not.toContain("<script>");
    expect(world.delivered[0].html).toContain("&lt;script&gt;");
  });
});

describe("billing alert copy", () => {
  it("says lookups were skipped when nothing was flagged", async () => {
    const world = new World();
    await world.alert(
      orphanEvent({ orphans: 0, unmapped: 0, errors: 3, subscriptions: [] }),
    );
    expect(world.delivered[0].subject).toBe(
      "[aether] orphan subscription check skipped 3 subscription(s) on lookup errors (dry run)",
    );
    expect(world.delivered[0].html).toContain("some lookups failed");
  });

  it("leaves an unknown amount blank instead of showing zero", async () => {
    const world = new World();
    await world.alert(
      orphanEvent({
        subscriptions: [
          {
            subscriptionId: "sub_noamount",
            amount: null,
            currency: null,
            classification: "orphan",
            action: "reported",
          },
          null,
        ],
      }),
    );
    expect(world.delivered[0].html).toContain("sub_noamount");
    expect(world.delivered[0].html).not.toContain("0.00");
  });

  it("does not divide zero-decimal currencies", async () => {
    const world = new World();
    await world.alert(
      orphanEvent({
        subscriptions: [
          {
            subscriptionId: "sub_yen",
            amount: 500,
            currency: "jpy",
            classification: "orphan",
            action: "reported",
          },
        ],
      }),
    );
    expect(world.delivered[0].html).toContain("500 JPY");
  });

  it("warns staff when the enforce circuit breaker tripped", async () => {
    const world = new World();
    await world.alert(orphanEvent({ mode: "enforce", breakerTripped: true }));
    expect(world.delivered[0].html).toContain("canceled nothing");
  });
});

describe("billing alert schema", () => {
  /** Payloads shaped like each producer's reconciler sends them */
  const fixtures: Record<string, Json> = {
    "aether.billing.orphan_subscriptions_found": {
      mode: "dry-run",
      checkedAt: "2026-11-30T12:00:00.000Z",
      checked: 8,
      orphans: 1,
      unmapped: 0,
      canceled: 0,
      errors: 0,
      subscriptions: [
        {
          subscriptionId: "sub_a",
          customerId: "cus_a",
          status: "active",
          amount: 2000,
          currency: "usd",
          interval: null,
          classification: "orphan",
          reason: "billing account closed",
          action: "reported",
        },
      ],
    },
    "crystal.billing.orphan_subscriptions_found": {
      mode: "enforce",
      checkedAt: "2026-11-30T12:00:00.000Z",
      checked: 0,
      orphans: 1,
      unmapped: 0,
      canceled: 1,
      errors: 0,
      breakerTripped: false,
      subscriptions: [
        {
          subscriptionId: "sub_c",
          customerId: null,
          connectedAccountId: "acct_c",
          status: "past_due",
          amount: null,
          currency: null,
          interval: null,
          classification: "orphan",
          reason: "creator workspace deleted",
          action: "canceled",
        },
      ],
    },
    "aether.billing.metering_gap_detected": gapEvent().data,
    "aether.billing.courtesy_credit_checked": courtesyEvent().data,
    "aether.billing.courtesy_credit_checked (not applied)": courtesyEvent({
      applied: false,
      reason: "no-overage",
      creditCents: 0,
      computeOverageCents: null,
      overageLineCents: null,
      invoiceTotalCents: null,
      invoiceNumber: "ABC-0042",
    }).data,
    "halo.billing.orphan_subscriptions_found": {
      mode: "dry-run",
      checkedAt: "2026-11-30T12:00:00.000Z",
      checked: 0,
      orphans: 0,
      unmapped: 0,
      canceled: 0,
      errors: 1,
      subscriptions: [],
      failures: [{ connectedAccountId: "acct_h", reason: "permission denied" }],
    },
  };

  it("accepts every producer's payload under the worker's validator", async () => {
    let rows: { name: string; payloadSchema: Json }[] = [];
    await seedEventSchemas(
      {
        insert: () => ({
          values: (values: typeof rows) => {
            rows = values;
            return { onConflictDoUpdate: async () => undefined };
          },
        }),
      },
      "platform-org",
    );
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    for (const [type, payload] of Object.entries(fixtures)) {
      const name = type.split(" ")[0];
      const registered = rows.find((r) => r.name === name);
      if (!registered) throw new Error(`${type} is not registered`);
      const validate = ajv.compile(registered.payloadSchema);
      expect({
        type,
        valid: validate(payload),
        errors: validate.errors,
      }).toEqual({ type, valid: true, errors: null });
    }
  });
});
