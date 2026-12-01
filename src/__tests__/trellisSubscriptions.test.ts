import { describe, expect, test } from "bun:test";

import {
  AETHER_ENTITLEMENT_TRANSFORM,
  trellisSubscriptions,
} from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";

const apiUrl = "https://api.trellis.omni.dev";

describe("Trellis subscriptions", () => {
  test("deliver entitlements to /webhooks/entitlements signed with Trellis's secret", () => {
    const [billing] = trellisSubscriptions({
      apiUrl,
      billingSecret: "billing-secret",
    });

    expect(billing).toMatchObject({
      name: "trellis-entitlements",
      sourcePattern: "omni.aether",
      targetUrl: `${apiUrl}/webhooks/entitlements`,
      hmacSecret: "billing-secret",
      signatureHeader: "x-billing-signature",
      payloadMode: "envelope",
      transform: AETHER_ENTITLEMENT_TRANSFORM,
    });
  });

  test("match the emitted entitlement types and nothing broader", () => {
    const [billing] = trellisSubscriptions({ apiUrl, billingSecret: "b" });

    for (const type of [
      "aether.entitlement.updated",
      "aether.entitlement.deleted",
    ])
      expect(matchGlobPattern(billing?.typePattern ?? "", type)).toBe(true);
    expect(
      matchGlobPattern(billing?.typePattern ?? "", "aether.billing.suspended"),
    ).toBe(false);
  });

  test("the transform emits the eventType Trellis switches on", () => {
    // trellis-api handles `entitlement.updated` / `entitlement.deleted`, so the
    // CloudEvent type must lose its `aether.` prefix
    expect(AETHER_ENTITLEMENT_TRANSFORM).toContain(
      '"eventType": $substringAfter(type, "aether.")',
    );
  });
});
