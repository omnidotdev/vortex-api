import { describe, expect, it } from "bun:test";

import { eventWorkflows } from "lib/db/seeds/eventWorkflows.seed";

/**
 * Halo's buyer and seller emails carry names merchants and buyers control
 * (store, product, variant, carrier, order number, buyer address). Each one
 * must reach the email as text, never as markup, and never break a subject
 * onto a second header line
 */

type Step = { id: string; code?: { source: string } };

const seeded = (name: string) => {
  const wf = eventWorkflows.find((w) => w.name === name);
  if (!wf) throw new Error(`no seeded workflow ${name}`);
  return wf.definition as unknown as { steps: Step[] };
};

const runBuild = (name: string, data: Record<string, unknown>) => {
  const step = seeded(name).steps.find((s) => s.id === "build-emails");
  if (!step?.code) throw new Error(`${name} has no build-emails step`);
  return new Function("input", step.code.source)({ d: data }) as Record<
    string,
    unknown
  >;
};

const IMG = "<img src=x onerror=alert(1)>";
const BREAKOUT = `"><a href="https://evil.test/a">click</a>`;
const SINGLE_BREAKOUT = `'><a href='https://evil.test/b'>click</a>`;
const HEADER = "Shop\r\nBcc: victim@evil.test";

const hostile = {
  orderId: "o1",
  orderNumber: `#1001${SINGLE_BREAKOUT}`,
  storeId: "s1",
  storeName: `${IMG}${HEADER}`,
  storeUrl: "javascript:alert(1)",
  buyerEmail: `buyer@example.com${IMG}`,
  sellerEmail: "seller@example.com",
  currency: "USD",
  subtotal: 900,
  total: 900,
  amount: `$9.00${BREAKOUT}`,
  carrier: `USPS${IMG}`,
  trackingNumber: `9400${BREAKOUT}`,
  trackingUrl: "javascript:alert(1)",
  hostedInvoiceUrl: "javascript:alert(1)",
  supportEmail: `help@aerial.test${IMG}`,
  lines: [
    {
      title: `Lion's Mane${IMG}`,
      variantTitle: `60 caps${BREAKOUT}`,
      quantity: `2${SINGLE_BREAKOUT}`,
      total: 900,
    },
  ],
  digitalDeliverables: [
    { productTitle: `Guide${IMG}`, accessUrl: "javascript:alert(1)" },
  ],
};

const HALO_EMAIL_WORKFLOWS = [
  "halo-order-confirmed",
  "halo-order-shipped",
  "halo-subscription-canceled",
  "halo-subscription-payment-failed",
];

const htmlParts = (out: Record<string, unknown>) =>
  Object.entries(out).filter(
    ([key, value]) => key.endsWith("Html") && typeof value === "string",
  ) as Array<[string, string]>;

const subjects = (out: Record<string, unknown>) =>
  Object.entries(out).filter(([key]) => key.endsWith("Subject")) as Array<
    [string, string]
  >;

describe("halo email escaping", () => {
  it.each(HALO_EMAIL_WORKFLOWS)(
    "%s renders every merchant or buyer value as text",
    (name) => {
      const out = runBuild(name, hostile);
      const parts = htmlParts(out);
      expect(parts.length).toBeGreaterThan(0);

      for (const [, body] of parts) {
        expect(body).not.toContain("<img");
        expect(body).not.toContain('<a href="https://evil.test');
        expect(body).not.toContain("<a href='https://evil.test");
        expect(body).not.toContain("javascript:");
        expect(body).toContain("&lt;img src=x onerror=alert(1)&gt;");
      }
    },
  );

  it("escapes quotes, so a value cannot close an attribute", () => {
    const out = runBuild("halo-order-shipped", hostile);
    const body = out.buyerHtml as string;
    expect(body).toContain("9400&quot;&gt;&lt;a href=&quot;");
    expect(body).toContain("#1001&#39;&gt;&lt;a href=&#39;");
  });

  it("escapes every line item field and the buyer address in the seller email", () => {
    const out = runBuild("halo-order-confirmed", hostile);
    const seller = out.sellerHtml as string;
    expect(seller).toContain("buyer@example.com&lt;img");
    expect(seller).toContain("Lion&#39;s Mane&lt;img");
    expect(seller).toContain("60 caps&quot;&gt;&lt;a");
    expect(seller).toContain("2&#39;&gt;&lt;a");
  });

  it("never links a download, store, tracking, or invoice URL that is not http or https", () => {
    const confirmed = runBuild("halo-order-confirmed", hostile);
    expect(confirmed.buyerHtml).toContain("Guide&lt;img");
    const shipped = runBuild("halo-order-shipped", hostile);
    expect(shipped.buyerHtml).not.toContain("Track your package");
    const failed = runBuild("halo-subscription-payment-failed", hostile);
    expect(failed.buyerHtml).not.toContain("Pay the invoice");
  });

  it.each(HALO_EMAIL_WORKFLOWS)(
    "%s keeps every subject on one line",
    (name) => {
      const out = runBuild(name, hostile);
      const subs = subjects(out);
      expect(subs.length).toBeGreaterThan(0);
      for (const [, subject] of subs) {
        expect(subject).not.toMatch(/[\r\n]/);
      }
    },
  );
});
