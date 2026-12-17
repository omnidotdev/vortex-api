import { describe, expect, it } from "bun:test";

import { HTML_RENDERER_SOURCE } from "lib/email/htmlRenderer";
import orderConfirmed from "../lib/db/seeds/haloOrderConfirmed.workflow.json";
import orderShipped from "../lib/db/seeds/haloOrderShipped.workflow.json";

/**
 * Halo order emails come from the store (its name on the platform sender),
 * never name a single-variant product by its placeholder variant title, and
 * the receipt and seller notice say where the order ships
 */

type Wf = { steps: Array<Record<string, unknown>> };

const stepById = (wf: Wf, id: string) =>
  wf.steps.find((s) => s.id === id) as Record<string, unknown>;

const SENDER = "orders@send.omni.dev";

const runBuild = (
  wf: Wf,
  data: Record<string, unknown>,
  sender: unknown = SENDER,
) => {
  const step = stepById(wf, "build-emails") as { code: { source: string } };
  return new Function("input", `${HTML_RENDERER_SOURCE}\n${step.code.source}`)({
    d: data,
    sender,
  }) as {
    buyerHtml: string;
    sellerHtml?: string;
    from: string;
  };
};

const base = {
  fulfillmentId: "f1",
  orderId: "o1",
  orderNumber: "#1001",
  storeId: "st1",
  storeName: "Aerial Biotechnics",
  buyerEmail: "buyer@example.com",
  sellerEmail: "seller@example.com",
  currency: "USD",
  subtotal: 900,
  total: 900,
  lines: [
    {
      title: "Lion's Mane",
      variantTitle: "Default Title",
      quantity: 1,
      total: 900,
    },
  ],
};

const address = {
  name: "Ada Lovelace",
  company: null,
  line1: "1 Main St",
  line2: "Apt 2",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};

const workflows: Array<[string, Wf, string[]]> = [
  ["order confirmed", orderConfirmed as Wf, ["send-buyer", "send-seller"]],
  ["order shipped", orderShipped as Wf, ["send-buyer"]],
];

describe("halo order emails come from the store", () => {
  it.each(workflows)("%s reads the platform sender address", (_, wf) => {
    const build = stepById(wf, "build-emails") as {
      code: { inputs: Record<string, string> };
    };
    expect(build.code.inputs.sender).toBe(
      "{{ env.HERALD_SENDER_EMAIL_ADDRESS }}",
    );
  });

  it.each(workflows)("%s sends with the built from", (_, wf, sends) => {
    for (const id of sends) {
      const send = stepById(wf, id) as { email: { from?: string } };
      expect(send.email.from).toBe("{{steps['build-emails'].output.from}}");
    }
  });

  it.each(workflows)("%s names the store on the platform sender", (_, wf) => {
    expect(runBuild(wf, base).from).toBe(
      "Aerial Biotechnics <orders@send.omni.dev>",
    );
  });

  it.each(workflows)(
    "%s quotes a store name with special characters",
    (_, wf) => {
      expect(runBuild(wf, { ...base, storeName: 'Acme, "Inc."' }).from).toBe(
        '"Acme, \\"Inc.\\"" <orders@send.omni.dev>',
      );
    },
  );

  it.each(workflows)(
    "%s keeps a store name on one line with no address brackets",
    (_, wf) => {
      const { from } = runBuild(wf, {
        ...base,
        storeName: "Evil\r\nBcc: x@y.test <a@b.test>",
      });
      expect(from).not.toMatch(/[\r\n]/);
      expect(from.match(/</g)?.length).toBe(1);
      expect(from).toEndWith(" <orders@send.omni.dev>");
    },
  );

  it.each(workflows)(
    "%s falls back to the default sender without a sender address or store name",
    (_, wf) => {
      expect(runBuild(wf, base, null).from).toBe("");
      expect(runBuild(wf, base, "Omni <orders@send.omni.dev>").from).toBe("");
      expect(runBuild(wf, { ...base, storeName: "  " }).from).toBe("");
    },
  );
});

describe("halo order emails name products plainly", () => {
  it.each(workflows)("%s never shows a placeholder variant title", (_, wf) => {
    const out = runBuild(wf, base);
    expect(out.buyerHtml).toContain("Lion&#39;s Mane &times;");
    expect(out.buyerHtml).not.toContain("Default");
    expect(out.sellerHtml ?? "").not.toContain("Default");
  });

  it.each(workflows)("%s keeps a real option", (_, wf) => {
    const out = runBuild(wf, {
      ...base,
      lines: [
        { title: "Plant Protein", variantTitle: "Large", quantity: 2 },
        { title: "Sticker", variantTitle: "default", quantity: 1 },
      ],
    });
    expect(out.buyerHtml).toContain("Plant Protein - Large &times;");
    expect(out.buyerHtml).toContain("Sticker &times;");
  });
});

describe("the order confirmation says where the order ships", () => {
  const wf = orderConfirmed as Wf;

  it("shows the address on the receipt and the seller notice", () => {
    const out = runBuild(wf, { ...base, shippingAddress: address });
    const expected =
      "Shipping to</h3><p style='margin:0;font-size:14px;line-height:1.5'>Ada Lovelace<br>1 Main St<br>Apt 2<br>Austin, TX 78701<br>US</p>";
    expect(out.buyerHtml).toContain(expected);
    expect(out.sellerHtml).toContain(expected);
  });

  it("escapes the address", () => {
    const out = runBuild(wf, {
      ...base,
      shippingAddress: { ...address, line1: "<img src=x onerror=alert(1)>" },
    });
    expect(out.buyerHtml).not.toContain("<img");
    expect(out.buyerHtml).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("leaves the section out without an address", () => {
    for (const shippingAddress of [undefined, null, "1 Main St"]) {
      const out = runBuild(wf, { ...base, shippingAddress });
      expect(out.buyerHtml).not.toContain("Shipping to");
      expect(out.sellerHtml).not.toContain("Shipping to");
    }
  });
});
