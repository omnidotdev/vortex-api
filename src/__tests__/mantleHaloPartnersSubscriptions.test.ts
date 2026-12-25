import { describe, expect, test } from "bun:test";

import jsonata from "jsonata";

import {
  MANTLE_HALO_PARTNERS_TRANSFORM,
  mantleHaloPartnersSubscriptions,
} from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";
import { matchesCondition } from "lib/subscriptions/condition";

/** The envelope the worker builds in envelope mode, before the transform */
const envelope = (type: string, data: Record<string, unknown>) => ({
  specversion: "1.0",
  id: "evt-1",
  type,
  source: "omni.halo",
  time: "2026-12-21T12:00:00.000Z",
  data,
});

const confirmed = (data: Record<string, unknown> = {}) =>
  envelope("halo.order.confirmed", {
    orderId: "order-1",
    orderNumber: "ORD-1",
    storeId: "store-1",
    organizationId: "org-1",
    storeName: "Aerial",
    buyerEmail: "buyer@example.com",
    sellerEmail: "seller@example.com",
    currency: "USD",
    subtotal: 5000,
    discountTotal: 500,
    shippingTotal: 599,
    taxTotal: 413,
    total: 5512,
    lines: [
      {
        title: "Serenity",
        variantTitle: null,
        productId: "product-serenity",
        quantity: 1,
        unitPrice: 3000,
        total: 3000,
        discountApplied: true,
        discountAmount: 500,
      },
      {
        title: "Protein",
        variantTitle: "Vanilla",
        productId: "product-protein",
        quantity: 2,
        unitPrice: 1000,
        total: 2000,
        discountApplied: false,
        discountAmount: 0,
      },
    ],
    shippingAddress: { line1: "1 Main St" },
    discountCode: "JANE",
    ...data,
  });

/**
 * Partner programs that sell on Halo run in Mantle on Halo's order
 * outcomes, delivered to one signed endpoint without buyer details
 */
describe("Mantle Halo partners subscriptions", () => {
  const subs = mantleHaloPartnersSubscriptions({
    apiUrl: "https://api.mantle.omni.dev/",
    secret: "halo-partners-secret",
  });

  test("deliver confirmed and cancelled orders, refunds and disputes, signed, to the Halo partners webhook", () => {
    expect(subs.map((s) => [s.name, s.sourcePattern, s.typePattern])).toEqual([
      [
        "mantle-halo-partners-orders-confirmed",
        "omni.halo",
        "halo.order.confirmed",
      ],
      [
        "mantle-halo-partners-orders-cancelled",
        "omni.halo",
        "halo.order.cancelled",
      ],
      [
        "mantle-halo-partners-payments-refunded",
        "omni.halo",
        "halo.payment.refunded",
      ],
      [
        "mantle-halo-partners-payments-disputed",
        "omni.halo",
        "halo.payment.disputed",
      ],
    ]);
    for (const sub of subs)
      expect(sub).toMatchObject({
        targetUrl: "https://api.mantle.omni.dev/webhooks/halo-partners",
        hmacSecret: "halo-partners-secret",
        signatureHeader: "x-vortex-signature",
        payloadMode: "envelope",
        transform: MANTLE_HALO_PARTNERS_TRANSFORM,
      });
  });

  test("match only those four Halo events", () => {
    const matches = (type: string) =>
      subs.some((sub) => matchGlobPattern(sub.typePattern, type));

    expect(matches("halo.order.confirmed")).toBe(true);
    expect(matches("halo.order.cancelled")).toBe(true);
    expect(matches("halo.payment.refunded")).toBe(true);
    expect(matches("halo.payment.disputed")).toBe(true);
    expect(matches("halo.order.completed")).toBe(false);
    expect(matches("halo.payment.captured")).toBe(false);
  });

  test("send a confirmed order only when it carries a discount code", () => {
    const first = subs[0];
    const condition = first && "condition" in first ? first.condition : null;
    expect(condition).toBeTruthy();
    expect(matchesCondition(condition, confirmed())).toBe(true);
    expect(matchesCondition(condition, confirmed({ discountCode: null }))).toBe(
      false,
    );
    const { discountCode: _code, ...withoutCode } = confirmed().data;
    expect(
      matchesCondition(
        condition,
        envelope("halo.order.confirmed", withoutCode),
      ),
    ).toBe(false);
  });

  test("the transform keeps the order, code, money and each line's coverage, never the buyer", async () => {
    expect(
      await jsonata(MANTLE_HALO_PARTNERS_TRANSFORM).evaluate(confirmed()),
    ).toEqual({
      id: "evt-1",
      type: "halo.order.confirmed",
      time: "2026-12-21T12:00:00.000Z",
      data: {
        orderId: "order-1",
        storeId: "store-1",
        organizationId: "org-1",
        discountCode: "JANE",
        currency: "USD",
        subtotal: 5000,
        discountTotal: 500,
        shippingTotal: 599,
        taxTotal: 413,
        total: 5512,
        lines: [
          {
            productId: "product-serenity",
            quantity: 1,
            total: 3000,
            discountApplied: true,
            discountAmount: 500,
          },
          {
            productId: "product-protein",
            quantity: 2,
            total: 2000,
            discountApplied: false,
            discountAmount: 0,
          },
        ],
      },
    });

    expect(
      await jsonata(MANTLE_HALO_PARTNERS_TRANSFORM).evaluate(
        envelope("halo.payment.refunded", {
          paymentId: "payment-1",
          orderId: "order-1",
          storeId: "store-1",
          organizationId: "org-1",
          amount: null,
          refundedAmount: 5512,
          currency: "USD",
          full: true,
        }),
      ),
    ).toMatchObject({
      data: {
        orderId: "order-1",
        refundedAmount: 5512,
        currency: "USD",
        full: true,
      },
    });
  });

  test("the transform keeps when Halo confirmed, cancelled or refunded the order", async () => {
    const transform = jsonata(MANTLE_HALO_PARTNERS_TRANSFORM);
    const at = "2026-12-24T23:50:00.000Z";

    expect(
      await transform.evaluate(confirmed({ confirmedAt: at })),
    ).toMatchObject({
      time: "2026-12-21T12:00:00.000Z",
      data: { confirmedAt: at },
    });
    expect(
      await transform.evaluate(
        envelope("halo.order.cancelled", {
          orderId: "order-1",
          storeId: "store-1",
          organizationId: "org-1",
          reason: "buyer asked",
          cancelledAt: at,
        }),
      ),
    ).toMatchObject({ data: { orderId: "order-1", cancelledAt: at } });
    expect(
      await transform.evaluate(
        envelope("halo.payment.refunded", {
          paymentId: "payment-1",
          orderId: "order-1",
          storeId: "store-1",
          organizationId: "org-1",
          refundedAmount: 5512,
          currency: "USD",
          full: true,
          refundedAt: at,
        }),
      ),
    ).toMatchObject({ data: { orderId: "order-1", refundedAt: at } });
  });

  test("deliver every dispute state, with no condition", () => {
    const disputed = subs.find(
      (sub) => sub.typePattern === "halo.payment.disputed",
    );
    expect(disputed).toBeDefined();
    expect(disputed && "condition" in disputed).toBe(false);
  });

  test("the transform keeps the dispute and nothing about the buyer", async () => {
    const delivered = await jsonata(MANTLE_HALO_PARTNERS_TRANSFORM).evaluate(
      envelope("halo.payment.disputed", {
        orderId: "order-1",
        storeId: "store-1",
        organizationId: "org-1",
        disputeId: "dp_1",
        status: "needs_response",
        amountDisputed: 5512,
        currency: "USD",
        disputedAt: "2026-12-20T09:30:00.000Z",
        // Never sent by Halo, but stripped if it ever were
        buyerEmail: "buyer@example.com",
      }),
    );

    expect(delivered).toEqual({
      id: "evt-1",
      type: "halo.payment.disputed",
      time: "2026-12-21T12:00:00.000Z",
      data: {
        orderId: "order-1",
        storeId: "store-1",
        organizationId: "org-1",
        disputeId: "dp_1",
        status: "needs_response",
        amountDisputed: 5512,
        currency: "USD",
        disputedAt: "2026-12-20T09:30:00.000Z",
      },
    });
  });

  test("the transform keeps a line Halo recorded no coverage for, and omits lines an event lacks", async () => {
    const transform = jsonata(MANTLE_HALO_PARTNERS_TRANSFORM);

    // An order placed before Halo recorded coverage: Mantle falls back
    const older = (await transform.evaluate(
      confirmed({
        lines: [
          { title: "Serenity", quantity: 1, unitPrice: 5000, total: 5000 },
        ],
      }),
    )) as { data: Record<string, unknown> };
    expect(older.data.lines).toEqual([{ quantity: 1, total: 5000 }]);

    const single = (await transform.evaluate(
      confirmed({
        lines: [
          {
            title: "Serenity",
            productId: "product-serenity",
            quantity: 1,
            total: 5000,
            discountApplied: null,
            discountAmount: null,
          },
        ],
      }),
    )) as { data: Record<string, unknown> };
    // Still a list for one line
    expect(single.data.lines).toEqual([
      {
        productId: "product-serenity",
        quantity: 1,
        total: 5000,
        discountApplied: null,
        discountAmount: null,
      },
    ]);

    const cancelled = (await transform.evaluate(
      envelope("halo.order.cancelled", {
        orderId: "order-1",
        storeId: "store-1",
        organizationId: "org-1",
        reason: null,
      }),
    )) as { data: Record<string, unknown> };
    expect(cancelled.data).not.toHaveProperty("lines");
  });
});
