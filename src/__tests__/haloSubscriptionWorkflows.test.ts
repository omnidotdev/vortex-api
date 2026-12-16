import { describe, expect, it } from "bun:test";

import { HTML_RENDERER_SOURCE } from "lib/email/htmlRenderer";
import orderConfirmed from "../lib/db/seeds/haloOrderConfirmed.workflow.json";
import canceled from "../lib/db/seeds/haloSubscriptionCanceled.workflow.json";
import paymentFailed from "../lib/db/seeds/haloSubscriptionPaymentFailed.workflow.json";

type Wf = { executor: string; steps: Array<Record<string, unknown>> };

const stepById = (wf: Wf, id: string) =>
  wf.steps.find((s) => s.id === id) as Record<string, unknown>;

const runBuild = (wf: Wf, data: Record<string, unknown>) => {
  const step = stepById(wf, "build-emails") as { code: { source: string } };
  return new Function("input", `${HTML_RENDERER_SOURCE}\n${step.code.source}`)({
    d: data,
  }) as Record<string, unknown>;
};

const trigger = (wf: Wf) =>
  (
    stepById(wf, "trigger") as {
      trigger: { config: { pattern: string; source: string } };
    }
  ).trigger.config;

describe("halo subscription lifecycle workflows", () => {
  it("target the right events on omni.halo, hatchet", () => {
    expect((paymentFailed as Wf).executor).toBe("hatchet");
    expect(trigger(paymentFailed as Wf).pattern).toBe(
      "halo.subscription.payment_failed",
    );
    expect(trigger(canceled as Wf).pattern).toBe("halo.subscription.canceled");
    expect(trigger(paymentFailed as Wf).source).toBe("omni.halo");
    expect(trigger(canceled as Wf).source).toBe("omni.halo");
  });

  it("payment-failed is an action-required buyer notice with store + amount", () => {
    const out = runBuild(paymentFailed as Wf, {
      subscriptionId: "s1",
      buyerEmail: "b@x.com",
      storeName: "Acme Store",
      amount: "$9.00",
      currency: "USD",
    });
    expect(out.buyerEmail).toBe("b@x.com");
    expect(out.buyerSubject).toContain("Action required");
    expect(out.buyerHtml).toContain("Acme Store");
    expect(out.buyerHtml).toContain("$9.00");
  });

  it("canceled is a buyer confirmation naming the store", () => {
    const out = runBuild(canceled as Wf, {
      subscriptionId: "s1",
      buyerEmail: "b@x.com",
      storeName: "Acme Store",
    });
    expect(out.buyerEmail).toBe("b@x.com");
    expect(out.buyerHtml).toContain("canceled");
    expect(out.buyerHtml).toContain("Acme Store");
  });

  it("payment-failed links the hosted invoice so the buyer can pay", () => {
    const out = runBuild(paymentFailed as Wf, {
      buyerEmail: "b@x.com",
      storeName: "Acme Store",
      hostedInvoiceUrl: "https://invoice.stripe.com/i/acct_1/test_abc",
    });
    expect(out.buyerHtml).toContain(
      "href='https://invoice.stripe.com/i/acct_1/test_abc'",
    );
    expect(out.buyerHtml).not.toContain("mailto:support@omni.dev");
  });

  it("payment-failed without an invoice link points to support", () => {
    const out = runBuild(paymentFailed as Wf, {
      buyerEmail: "b@x.com",
      storeName: "Acme Store",
    });
    expect(out.buyerHtml).toContain("href='mailto:support@omni.dev'");
  });

  it("order confirmation links support for questions", () => {
    const out = runBuild(orderConfirmed as Wf, {
      buyerEmail: "b@x.com",
      storeName: "Acme Store",
      orderNumber: "#1001",
      lines: [],
      total: 900,
    });
    expect(out.buyerHtml).toContain("href='mailto:support@omni.dev'");
    expect(out.buyerHtml).not.toContain("reply to this email");
  });
});
