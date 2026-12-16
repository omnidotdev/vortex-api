import { describe, expect, it } from "bun:test";

import { HTML_RENDERER_SOURCE } from "lib/email/htmlRenderer";
import orderConfirmed from "../lib/db/seeds/haloOrderConfirmed.workflow.json";
import orderShipped from "../lib/db/seeds/haloOrderShipped.workflow.json";
import canceled from "../lib/db/seeds/haloSubscriptionCanceled.workflow.json";
import paymentFailed from "../lib/db/seeds/haloSubscriptionPaymentFailed.workflow.json";

/**
 * Halo buyer emails name the store's support address and reply to the store
 * when halo-api sends the store's contact addresses (`supportEmail`, `replyTo`)
 * on the event, and keep the platform default when it does not (an event from
 * a halo-api that predates the fields, or a store that set none)
 */

type Wf = { steps: Array<Record<string, unknown>> };

const stepById = (wf: Wf, id: string) =>
  wf.steps.find((s) => s.id === id) as Record<string, unknown>;

const runBuild = (wf: Wf, data: Record<string, unknown>) => {
  const step = stepById(wf, "build-emails") as { code: { source: string } };
  return new Function("input", `${HTML_RENDERER_SOURCE}\n${step.code.source}`)({
    d: data,
  }) as {
    buyerHtml: string;
    replyTo: string;
    sellerHtml?: string;
  };
};

const base = {
  subscriptionId: "s1",
  fulfillmentId: "f1",
  orderId: "o1",
  orderNumber: "#1001",
  storeId: "st1",
  storeName: "Aerial Biotechnics",
  buyerEmail: "buyer@example.com",
  sellerEmail: "seller@example.com",
  currency: "USD",
  total: 900,
  amount: "$9.00",
  lines: [
    { title: "Lion's Mane", variantTitle: null, quantity: 1, total: 900 },
  ],
};

const workflows: Array<[string, Wf]> = [
  ["order confirmed", orderConfirmed as Wf],
  ["order shipped", orderShipped as Wf],
  ["subscription payment failed", paymentFailed as Wf],
  ["subscription canceled", canceled as Wf],
];

/** Workflows whose buyer email always names a support address */
const alwaysNamesSupport: Array<[string, Wf]> = workflows.filter(
  ([name]) => name !== "subscription canceled",
);

describe("halo buyer emails and the store's contact addresses", () => {
  it.each(workflows)(
    "%s sends the buyer email with the built reply-to",
    (_, wf) => {
      const send = stepById(wf, "send-buyer") as {
        email: { replyTo?: string };
      };
      expect(send.email.replyTo).toBe(
        "{{steps['build-emails'].output.replyTo}}",
      );
    },
  );

  it.each(workflows)("%s replies to the store's reply-to address", (_, wf) => {
    const out = runBuild(wf, {
      ...base,
      supportEmail: "help@aerial.test",
      replyTo: "orders@aerial.test",
    });
    expect(out.replyTo).toBe("orders@aerial.test");
  });

  it.each(workflows)(
    "%s replies to the support address when no reply-to is set",
    (_, wf) => {
      const out = runBuild(wf, { ...base, supportEmail: "help@aerial.test" });
      expect(out.replyTo).toBe("help@aerial.test");
    },
  );

  it.each(workflows)(
    "%s keeps the default sender's reply-to without store addresses",
    (_, wf) => {
      expect(runBuild(wf, base).replyTo).toBe("");
      expect(
        runBuild(wf, { ...base, supportEmail: null, replyTo: null }).replyTo,
      ).toBe("");
    },
  );

  it.each(workflows)(
    "%s ignores an address that is not one plain email",
    (_, wf) => {
      const out = runBuild(wf, {
        ...base,
        supportEmail: "help@aerial.test'><script>x</script>",
        replyTo: "a@b.test, c@d.test",
      });
      expect(out.replyTo).toBe("");
      expect(out.buyerHtml).not.toContain("<script>");
      expect(out.buyerHtml).not.toContain("aerial.test'");
    },
  );

  it.each(alwaysNamesSupport)(
    "%s names the store's support address",
    (_, wf) => {
      const out = runBuild(wf, { ...base, supportEmail: "help@aerial.test" });
      expect(out.buyerHtml).toContain(
        "href='mailto:help@aerial.test'>help@aerial.test</a>",
      );
      expect(out.buyerHtml).not.toContain("support@omni.dev");
    },
  );

  it.each(alwaysNamesSupport)(
    "%s falls back to the platform support address",
    (_, wf) => {
      const out = runBuild(wf, base);
      expect(out.buyerHtml).toContain(
        "href='mailto:support@omni.dev'>support@omni.dev</a>",
      );
    },
  );

  it("the cancellation names the store's support address only when set", () => {
    const withSupport = runBuild(canceled as Wf, {
      ...base,
      supportEmail: "help@aerial.test",
    });
    expect(withSupport.buyerHtml).toContain(
      "href='mailto:help@aerial.test'>help@aerial.test</a>",
    );
    expect(runBuild(canceled as Wf, base).buyerHtml).not.toContain("mailto:");
  });

  it("the seller notification is unchanged", () => {
    const out = runBuild(orderConfirmed as Wf, {
      ...base,
      supportEmail: "help@aerial.test",
    });
    expect(out.sellerHtml).not.toContain("help@aerial.test");
    const sendSeller = stepById(orderConfirmed as Wf, "send-seller") as {
      email: { replyTo?: string };
    };
    expect(sendSeller.email.replyTo).toBeUndefined();
  });
});
