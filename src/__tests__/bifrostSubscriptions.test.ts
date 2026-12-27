import { describe, expect, test } from "bun:test";

import jsonata from "jsonata";

import {
  AETHER_ENTITLEMENT_TRANSFORM,
  IDP_EVENT_TRANSFORM,
  ORG_DELETED_TRANSFORM,
  bifrostSubscriptions,
} from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";

const apiUrl = "https://api.bifrost.omni.dev";

describe("Bifrost subscriptions", () => {
  test("deliver entitlements to /webhooks/billing and workspace and account deletions to /webhooks/idp", () => {
    const subs = bifrostSubscriptions({
      apiUrl,
      billingSecret: "billing-secret",
      idpSecret: "idp-secret",
    });
    const [billing, idp, account] = subs;

    expect(subs.map((s) => [s.name, s.typePattern])).toEqual([
      ["bifrost-entitlements", "aether.entitlement.*"],
      ["bifrost-idp-org-deleted", "gatekeeper.organization.deleted"],
      ["bifrost-idp-user-deleted", "gatekeeper.user.deleted"],
    ]);
    expect(billing).toMatchObject({
      name: "bifrost-entitlements",
      sourcePattern: "omni.aether",
      targetUrl: `${apiUrl}/webhooks/billing`,
      hmacSecret: "billing-secret",
      signatureHeader: "x-billing-signature",
      payloadMode: "envelope",
      transform: AETHER_ENTITLEMENT_TRANSFORM,
    });
    expect(idp).toMatchObject({
      name: "bifrost-idp-org-deleted",
      sourcePattern: "omni.gatekeeper",
      targetUrl: `${apiUrl}/webhooks/idp`,
      hmacSecret: "idp-secret",
      signatureHeader: "x-idp-signature",
      payloadMode: "envelope",
      transform: ORG_DELETED_TRANSFORM,
    });
    expect(account).toMatchObject({
      name: "bifrost-idp-user-deleted",
      description:
        "Deliver gatekeeper.user.deleted to Bifrost to record the account as deleted, clear its applicant details and close its pending applications, remove its workspace memberships, and forget it as a policy notice recipient",
      sourcePattern: "omni.gatekeeper",
      targetUrl: `${apiUrl}/webhooks/idp`,
      hmacSecret: "idp-secret",
      signatureHeader: "x-idp-signature",
      payloadMode: "envelope",
      transform: IDP_EVENT_TRANSFORM,
    });
  });

  test("match the emitted event types and nothing broader", () => {
    const [billing, idp, account] = bifrostSubscriptions({
      apiUrl,
      billingSecret: "b",
      idpSecret: "i",
    });

    for (const type of [
      "aether.entitlement.updated",
      "aether.entitlement.deleted",
    ])
      expect(matchGlobPattern(billing?.typePattern ?? "", type)).toBe(true);
    expect(
      matchGlobPattern(billing?.typePattern ?? "", "aether.billing.suspended"),
    ).toBe(false);

    expect(
      matchGlobPattern(
        idp?.typePattern ?? "",
        "gatekeeper.organization.deleted",
      ),
    ).toBe(true);
    expect(
      matchGlobPattern(
        idp?.typePattern ?? "",
        "gatekeeper.organization.updated",
      ),
    ).toBe(false);

    expect(
      matchGlobPattern(account?.typePattern ?? "", "gatekeeper.user.deleted"),
    ).toBe(true);
    for (const type of ["gatekeeper.user.created", "gatekeeper.user.updated"])
      expect(matchGlobPattern(account?.typePattern ?? "", type)).toBe(false);
  });

  test("skip a subscription whose secret is unset", () => {
    expect(
      bifrostSubscriptions({ apiUrl, billingSecret: "b" }).map((s) => s.name),
    ).toEqual(["bifrost-entitlements"]);
    expect(
      bifrostSubscriptions({ apiUrl, idpSecret: "i" }).map((s) => s.name),
    ).toEqual(["bifrost-idp-org-deleted", "bifrost-idp-user-deleted"]);
    expect(bifrostSubscriptions({ apiUrl })).toEqual([]);
  });

  test("transforms emit the eventType the receivers switch on", () => {
    expect(AETHER_ENTITLEMENT_TRANSFORM).toContain(
      '"eventType": $substringAfter(type, "aether.")',
    );
    expect(AETHER_ENTITLEMENT_TRANSFORM).toContain('"productId": data.appId');
    expect(ORG_DELETED_TRANSFORM).toContain(
      '"eventType": "organization.deleted"',
    );
    expect(ORG_DELETED_TRANSFORM).toContain(
      '"organizationId": data.organizationId',
    );
  });

  test("an account deletion arrives as the flat body bifrost-api switches on", async () => {
    const account = bifrostSubscriptions({ apiUrl, idpSecret: "i" }).find(
      (s) => s.name === "bifrost-idp-user-deleted",
    );
    expect(account?.transform).toBe(IDP_EVENT_TRANSFORM);
    const rendered = await jsonata(IDP_EVENT_TRANSFORM).evaluate({
      specversion: "1.0",
      id: "evt-1",
      source: "omni.gatekeeper",
      type: "gatekeeper.user.deleted",
      time: "2026-12-26T12:00:00.000Z",
      data: { userId: "gk-user-1" },
    });

    // the worker sends JSON.stringify of the result, so compare what arrives
    expect(JSON.parse(JSON.stringify(rendered))).toEqual({
      eventType: "user.deleted",
      userId: "gk-user-1",
      timestamp: "2026-12-26T12:00:00.000Z",
    });
  });
});
