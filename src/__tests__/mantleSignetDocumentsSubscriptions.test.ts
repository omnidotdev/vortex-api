import { describe, expect, test } from "bun:test";

import { mantleSignetDocumentsSubscriptions } from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";

/**
 * Signet document outcomes reach Mantle, which records a partner's signed
 * onboarding (agreement and W-9) or reopens a voided one
 */
describe("Mantle Signet documents subscriptions", () => {
  const subs = mantleSignetDocumentsSubscriptions({
    apiUrl: "https://api.mantle.omni.dev/",
    secret: "mantle-signet-secret",
  });

  test("deliver signatures and completed and voided documents, signed, as the untransformed envelope", () => {
    const shared = {
      sourcePattern: "omni.signet",
      targetUrl: "https://api.mantle.omni.dev/webhooks/signet",
      hmacSecret: "mantle-signet-secret",
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    };

    expect(subs).toHaveLength(3);
    expect(subs[0]).toMatchObject({
      ...shared,
      name: "mantle-signet-signatures-completed",
      typePattern: "signet.signature.completed",
    });
    expect(subs[1]).toMatchObject({
      ...shared,
      name: "mantle-signet-documents-completed",
      typePattern: "signet.document.completed",
    });
    expect(subs[2]).toMatchObject({
      ...shared,
      name: "mantle-signet-documents-voided",
      typePattern: "signet.document.voided",
    });
  });

  test("match only signatures, and completed and voided documents", () => {
    const matches = (type: string) =>
      subs.some((sub) => matchGlobPattern(sub.typePattern, type));

    expect(matches("signet.signature.completed")).toBe(true);
    expect(matches("signet.document.completed")).toBe(true);
    expect(matches("signet.document.voided")).toBe(true);
    expect(matches("signet.document.sent")).toBe(false);
    expect(matches("signet.document.signed")).toBe(false);
    expect(matches("gatekeeper.organization.deleted")).toBe(false);
  });
});
