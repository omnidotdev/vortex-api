import { describe, expect, it } from "bun:test";

import { HTML_RENDERER_SOURCE } from "lib/email/htmlRenderer";
import orderConfirmed from "../lib/db/seeds/haloOrderConfirmed.workflow.json";
import orderShipped from "../lib/db/seeds/haloOrderShipped.workflow.json";

/**
 * A Halo store with its own sending domain (verified in Herald, set by the
 * platform on the store) gets order emails from that address; every other
 * store keeps the platform sender
 */

type Wf = { steps: Array<Record<string, unknown>> };

const SENDER = "orders@send.omni.dev";
const STORE_SENDER = "orders@send.aerialbiotechnics.com";

const runBuild = (
  wf: Wf,
  data: Record<string, unknown>,
  sender: unknown = SENDER,
) => {
  const step = wf.steps.find((s) => s.id === "build-emails") as {
    code: { source: string };
  };
  return new Function("input", `${HTML_RENDERER_SOURCE}\n${step.code.source}`)({
    d: data,
    sender,
  }) as { from: string; fallbackFrom: string };
};

const base = {
  orderNumber: "#1001",
  storeName: "Aerial Biotechnics",
  buyerEmail: "buyer@example.com",
  sellerEmail: "seller@example.com",
  currency: "USD",
  subtotal: 900,
  total: 900,
  lines: [{ title: "Lion's Mane", quantity: 1, total: 900 }],
};

const workflows: Array<[string, Wf, string[]]> = [
  ["order confirmed", orderConfirmed as Wf, ["send-buyer", "send-seller"]],
  ["order shipped", orderShipped as Wf, ["send-buyer"]],
];

describe("halo order emails from the store's own domain", () => {
  it.each(workflows)("%s sends from the store's sender address", (_, wf) => {
    expect(runBuild(wf, { ...base, senderEmail: STORE_SENDER }).from).toBe(
      `Aerial Biotechnics <${STORE_SENDER}>`,
    );
  });

  it.each(workflows)(
    "%s uses the store's sender even without the platform sender",
    (_, wf) => {
      expect(
        runBuild(wf, { ...base, senderEmail: STORE_SENDER }, null).from,
      ).toBe(`Aerial Biotechnics <${STORE_SENDER}>`);
    },
  );

  it.each(workflows)(
    "%s sends the bare store address when the store has no name",
    (_, wf) => {
      expect(
        runBuild(wf, { ...base, storeName: "", senderEmail: STORE_SENDER })
          .from,
      ).toBe(STORE_SENDER);
    },
  );

  it.each(workflows)("%s falls back to the platform sender", (_, wf) => {
    for (const senderEmail of [undefined, null, ""]) {
      expect(runBuild(wf, { ...base, senderEmail }).from).toBe(
        `Aerial Biotechnics <${SENDER}>`,
      );
    }
  });

  it.each(workflows)(
    "%s ignores a sender that is not one plain address",
    (_, wf) => {
      for (const senderEmail of [
        "Evil <orders@send.evil.test>",
        "orders@send.evil.test\r\nBcc: x@y.test",
        "a@send.evil.test, b@send.evil.test",
        42,
      ]) {
        expect(runBuild(wf, { ...base, senderEmail }).from).toBe(
          `Aerial Biotechnics <${SENDER}>`,
        );
      }
    },
  );
});

describe("halo order emails never fail because of the store's sender", () => {
  it.each(workflows)("%s sends with a fallback sender", (_, wf, sends) => {
    for (const id of sends) {
      const send = wf.steps.find((s) => s.id === id) as {
        email: { fallbackFrom?: string };
      };
      expect(send.email.fallbackFrom).toBe(
        "{{steps['build-emails'].output.fallbackFrom}}",
      );
    }
  });

  it.each(workflows)(
    "%s falls back to the store's name on the platform sender",
    (_, wf) => {
      expect(
        runBuild(wf, { ...base, senderEmail: STORE_SENDER }).fallbackFrom,
      ).toBe(`Aerial Biotechnics <${SENDER}>`);
      expect(
        runBuild(wf, { ...base, storeName: "", senderEmail: STORE_SENDER })
          .fallbackFrom,
      ).toBe(SENDER);
    },
  );

  it.each(workflows)(
    "%s has no fallback when it already sends from the platform",
    (_, wf) => {
      expect(runBuild(wf, base).fallbackFrom).toBe("");
      expect(
        runBuild(wf, { ...base, senderEmail: "Evil <x@send.evil.test>" })
          .fallbackFrom,
      ).toBe("");
    },
  );
});
