import { describe, expect, test } from "bun:test";

import { mantleHeraldOptOutSubscription } from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";

/**
 * Herald unsubscribes reach Mantle, which withdraws the email consent of a
 * person who left a Mantle-backed audience
 */
describe("Mantle Herald opt-out subscription", () => {
  const sub = mantleHeraldOptOutSubscription({
    apiUrl: "https://api.mantle.omni.dev/",
    secret: "mantle-secret",
  });

  test("delivers Herald unsubscribes, signed, as the untransformed envelope", () => {
    expect(sub).toMatchObject({
      name: "mantle-herald-unsubscribe",
      sourcePattern: "omni.herald",
      typePattern: "herald.contact.unsubscribed",
      targetUrl: "https://api.mantle.omni.dev/webhooks/herald-events",
      hmacSecret: "mantle-secret",
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    });
  });

  test("matches only unsubscribes", () => {
    const matches = (type: string) => matchGlobPattern(sub.typePattern, type);

    expect(matches("herald.contact.unsubscribed")).toBe(true);
    expect(matches("herald.contact.created")).toBe(false);
    expect(matches("herald.message.delivered")).toBe(false);
  });
});
