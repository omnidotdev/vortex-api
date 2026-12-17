import { describe, expect, test } from "bun:test";

import {
  mantleHeraldSignupSubscription,
  mantleKeystoneFormSubscription,
} from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";

/**
 * People from Keystone reach Mantle: a site's form senders, and confirmed
 * newsletter subscribers (Herald's new contacts), each added to the
 * workspace's people when the workspace turned that on
 */
describe("Mantle people from Keystone subscriptions", () => {
  test("delivers Keystone form messages, signed, as the untransformed envelope", () => {
    const sub = mantleKeystoneFormSubscription({
      apiUrl: "https://api.mantle.omni.dev/",
      secret: "keystone-secret",
    });

    expect(sub).toMatchObject({
      name: "mantle-keystone-forms",
      sourcePattern: "omni.keystone",
      typePattern: "keystone.form.submitted",
      targetUrl: "https://api.mantle.omni.dev/webhooks/keystone-events",
      hmacSecret: "keystone-secret",
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    });
    expect(matchGlobPattern(sub.typePattern, "keystone.form.submitted")).toBe(
      true,
    );
    expect(matchGlobPattern(sub.typePattern, "keystone.site.moved")).toBe(
      false,
    );
  });

  test("delivers Herald's new contacts to the Herald events webhook", () => {
    const sub = mantleHeraldSignupSubscription({
      apiUrl: "https://api.mantle.omni.dev",
      secret: "herald-secret",
    });

    expect(sub).toMatchObject({
      name: "mantle-herald-signups",
      sourcePattern: "omni.herald",
      typePattern: "herald.contact.created",
      targetUrl: "https://api.mantle.omni.dev/webhooks/herald-events",
      hmacSecret: "herald-secret",
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    });
    expect(matchGlobPattern(sub.typePattern, "herald.contact.created")).toBe(
      true,
    );
    expect(
      matchGlobPattern(sub.typePattern, "herald.contact.unsubscribed"),
    ).toBe(false);
  });
});
