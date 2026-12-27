import { describe, expect, it } from "bun:test";

import { eventWorkflows } from "lib/db/seeds/eventWorkflows.seed";
import { HTML_RENDERER_SOURCE } from "lib/email/htmlRenderer";
import orderShipped from "../lib/db/seeds/haloOrderShipped.workflow.json";

type Wf = {
  executor: string;
  edges: Array<{ source: string; target: string; sourceHandle?: string }>;
  steps: Array<Record<string, unknown>>;
};

const wf = orderShipped as Wf;

const stepById = (id: string) =>
  wf.steps.find((s) => s.id === id) as Record<string, unknown>;

const runBuild = (data: Record<string, unknown>) => {
  const step = stepById("build-emails") as { code: { source: string } };
  return new Function("input", `${HTML_RENDERER_SOURCE}\n${step.code.source}`)({
    d: data,
  }) as {
    buyerEmail: string;
    buyerSubject: string;
    buyerHtml: string;
    hasBuyer: boolean;
  };
};

/** A shipped event as halo-api emits it, with tracking */
const shipped = {
  fulfillmentId: "f1",
  orderId: "o1",
  orderNumber: "#1001",
  storeId: "s1",
  storeName: "Aerial Biotechnics",
  storeUrl: "https://aerialbiotechnics.com",
  buyerEmail: "buyer@example.com",
  channel: null,
  carrier: "USPS",
  trackingNumber: "9400111899223",
  trackingUrl:
    "https://tools.usps.com/go/TrackConfirmAction?tLabels=9400111899223",
  shippedAt: "2026-12-16T15:00:00.000Z",
  deliveredAt: null,
  lines: [
    { title: "Lion's Mane", variantTitle: "60 capsules", quantity: 2 },
    { title: "Focus Blend", variantTitle: null, quantity: 1 },
  ],
};

describe("halo order shipped workflow", () => {
  it("triggers on halo.fulfillment.shipped from omni.halo, on hatchet", () => {
    const trigger = stepById("trigger") as {
      trigger: { config: { pattern: string; source: string } };
    };
    expect(trigger.trigger.config.pattern).toBe("halo.fulfillment.shipped");
    expect(trigger.trigger.config.source).toBe("omni.halo");
    expect(wf.executor).toBe("hatchet");
  });

  it("is seeded with a route for the shipped event", () => {
    const seeded = eventWorkflows.find((w) => w.name === "halo-order-shipped");
    expect(seeded).toBeDefined();
    expect(seeded?.routes).toEqual([
      {
        typePattern: "halo.fulfillment.shipped",
        sourcePattern: "omni.halo",
        priority: 10,
        celCondition: null,
      },
    ]);
  });

  it("gates the send with the comparison outside the braces", () => {
    const cond = stepById("check-buyer") as {
      condition: {
        expression: string;
        trueBranch: string;
        falseBranch: string;
      };
    };
    // The DSL executor reads everything between {{ }} as one path, so a
    // comparison inside the braces would always be false
    expect(cond.condition.expression).toBe(
      "{{steps['build-emails'].output.hasBuyer}} === true",
    );
    expect(cond.condition.trueBranch).toBe("send-buyer");
    expect(cond.condition.falseBranch).toBe("end");
    expect(wf.edges).toContainEqual({
      source: "check-buyer",
      target: "send-buyer",
      sourceHandle: "true",
    });
    expect(wf.edges).toContainEqual({
      source: "check-buyer",
      target: "end",
      sourceHandle: "false",
    });
  });

  it("names the store and order in the subject, not Halo", () => {
    const out = runBuild(shipped);
    expect(out.buyerEmail).toBe("buyer@example.com");
    expect(out.hasBuyer).toBe(true);
    expect(out.buyerSubject).toBe(
      "Your Aerial Biotechnics order #1001 has shipped",
    );
    expect(out.buyerSubject).not.toContain("Halo");
    expect(out.buyerHtml).not.toContain("Halo");
    expect(out.buyerHtml).toContain("Aerial Biotechnics");
  });

  it("links the tracking page and shows the carrier and number", () => {
    const out = runBuild(shipped);
    expect(out.buyerHtml).toContain(
      "href='https://tools.usps.com/go/TrackConfirmAction?tLabels=9400111899223'",
    );
    expect(out.buyerHtml).toContain("Track your package");
    expect(out.buyerHtml).toContain("with USPS");
    expect(out.buyerHtml).toContain("9400111899223");
    expect(out.buyerHtml).toContain("href='https://aerialbiotechnics.com'");
  });

  it("lists the items in the shipment", () => {
    const out = runBuild(shipped);
    expect(out.buyerHtml).toContain("In this shipment");
    expect(out.buyerHtml).toContain("Lion&#39;s Mane - 60 capsules &times; 2");
    expect(out.buyerHtml).toContain("Focus Blend &times; 1");
  });

  it("reads cleanly with no tracking at all", () => {
    const out = runBuild({
      ...shipped,
      carrier: null,
      trackingNumber: null,
      trackingUrl: null,
    });
    expect(out.buyerHtml).toContain("has no tracking number");
    expect(out.buyerHtml).not.toContain("Track your package");
    expect(out.buyerHtml).not.toContain("Tracking number");
    expect(out.buyerHtml).toContain(
      "shipped your order <strong>#1001</strong>.</p>",
    );
    expect(out.buyerHtml).not.toContain("undefined");
    expect(out.buyerHtml).not.toContain("null");
  });

  it("shows a tracking number without a link when there is no tracking URL", () => {
    const out = runBuild({ ...shipped, trackingUrl: null });
    expect(out.buyerHtml).toContain("Tracking number: <strong>9400111899223");
    expect(out.buyerHtml).not.toContain("Track your package");
    expect(out.buyerHtml).not.toContain("has no tracking number");
  });

  it("never links a tracking URL that is not http or https", () => {
    const out = runBuild({ ...shipped, trackingUrl: "javascript:alert(1)" });
    expect(out.buyerHtml).not.toContain("javascript:");
    expect(out.buyerHtml).not.toContain("Track your package");
  });

  it("escapes store and item names", () => {
    const out = runBuild({
      ...shipped,
      storeName: "<b>Store</b>",
      lines: [{ title: "<script>x</script>", variantTitle: null, quantity: 1 }],
    });
    expect(out.buyerHtml).not.toContain("<script>");
    expect(out.buyerHtml).not.toContain("<b>Store</b>");
    expect(out.buyerHtml).toContain("&lt;script&gt;");
  });

  it("sends nothing when the event has no buyer email (marketplace orders)", () => {
    const out = runBuild({ ...shipped, buyerEmail: null, channel: "amazon" });
    expect(out.hasBuyer).toBe(false);
    expect(out.buyerEmail).toBe("");
  });

  it("sends nothing for a shipped event without the order details", () => {
    // The payload halo-api sent before the event carried order details
    const out = runBuild({ fulfillmentId: "f1", orderId: "o1", storeId: "s1" });
    expect(out.hasBuyer).toBe(false);
  });
});
