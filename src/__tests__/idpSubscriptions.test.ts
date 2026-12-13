import { describe, expect, test } from "bun:test";

import {
  IDP_EVENT_TRANSFORM,
  ORG_IDENTITY_TRANSFORM,
  aetherSubscriptions,
  beaconSubscriptions,
  crystalOrgUpdatedSubscription,
  eyrieSubscriptions,
  fractalSubscriptions,
  heraldMemberSubscriptions,
  keystoneSubscriptions,
  workspaceDeletionReceivers,
  workspaceDeletionSubscriptions,
} from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";

describe("Keystone and Fractal identity subscriptions", () => {
  test("Keystone gets workspace deletions, member departures, and account deletions", () => {
    const subs = keystoneSubscriptions({
      apiUrl: "https://api.keystone.omni.dev",
      secret: "k-secret",
    });

    expect(subs.map((s) => [s.name, s.typePattern])).toEqual([
      ["keystone-idp-organization-deleted", "gatekeeper.organization.deleted"],
      ["keystone-idp-member-removed", "gatekeeper.member.removed"],
      ["keystone-idp-user-deleted", "gatekeeper.user.deleted"],
    ]);
    for (const sub of subs) {
      expect(sub).toMatchObject({
        sourcePattern: "omni.gatekeeper",
        targetUrl: "https://api.keystone.omni.dev/webhooks/idp",
        hmacSecret: "k-secret",
        signatureHeader: "x-idp-signature",
        payloadMode: "envelope",
        transform: IDP_EVENT_TRANSFORM,
      });
    }
  });

  test("Aether gets workspace creations, updates, and account and workspace deletions", () => {
    const subs = aetherSubscriptions({
      apiUrl: "https://api.billing.omni.dev",
      secret: "a-secret",
    });

    expect(subs.map((s) => [s.name, s.typePattern])).toEqual([
      ["aether-idp-organization-created", "gatekeeper.organization.created"],
      ["aether-idp-user-deleted", "gatekeeper.user.deleted"],
      ["aether-idp-organization-deleted", "gatekeeper.organization.deleted"],
      ["aether-idp-organization-updated", "gatekeeper.organization.updated"],
    ]);
    for (const sub of subs) {
      expect(sub).toMatchObject({
        sourcePattern: "omni.gatekeeper",
        targetUrl: "https://api.billing.omni.dev/webhooks/idp",
        hmacSecret: "a-secret",
        signatureHeader: "x-idp-signature",
        payloadMode: "envelope",
        transform: IDP_EVENT_TRANSFORM,
      });
    }
  });

  test("Fractal gets workspace deletions only", () => {
    const subs = fractalSubscriptions({
      apiUrl: "https://api.fractal.omni.dev",
      secret: "f-secret",
    });

    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      name: "fractal-idp-organization-deleted",
      typePattern: "gatekeeper.organization.deleted",
      targetUrl: "https://api.fractal.omni.dev/webhooks/idp",
      hmacSecret: "f-secret",
    });
  });

  test("Beacon's gateway gets account deletions only, under /api", () => {
    const subs = beaconSubscriptions({
      gatewayUrl: "https://gateway.beacon.omni.dev/",
      secret: "b-secret",
    });

    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      name: "beacon-idp-user-deleted",
      sourcePattern: "omni.gatekeeper",
      typePattern: "gatekeeper.user.deleted",
      targetUrl: "https://gateway.beacon.omni.dev/api/webhooks/idp",
      hmacSecret: "b-secret",
      signatureHeader: "x-idp-signature",
      payloadMode: "envelope",
      transform: IDP_EVENT_TRANSFORM,
    });
  });

  test("Eyrie gets account deletions only", () => {
    const subs = eyrieSubscriptions({
      apiUrl: "https://api.eyrie.omni.dev/",
      secret: "e-secret",
    });

    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      name: "eyrie-idp-user-deleted",
      sourcePattern: "omni.gatekeeper",
      typePattern: "gatekeeper.user.deleted",
      targetUrl: "https://api.eyrie.omni.dev/webhooks/idp",
      hmacSecret: "e-secret",
      signatureHeader: "x-idp-signature",
      payloadMode: "envelope",
      transform: IDP_EVENT_TRANSFORM,
    });
    expect(
      matchGlobPattern(subs[0]?.typePattern ?? "", "gatekeeper.user.created"),
    ).toBe(false);
  });

  test("each matches its own event type and nothing broader", () => {
    const [orgDeleted, memberRemoved] = keystoneSubscriptions({
      apiUrl: "https://k",
      secret: "s",
    });

    expect(
      matchGlobPattern(
        orgDeleted?.typePattern ?? "",
        "gatekeeper.organization.deleted",
      ),
    ).toBe(true);
    expect(
      matchGlobPattern(
        orgDeleted?.typePattern ?? "",
        "gatekeeper.organization.deletion_scheduled",
      ),
    ).toBe(false);
    expect(
      matchGlobPattern(
        memberRemoved?.typePattern ?? "",
        "gatekeeper.member.added",
      ),
    ).toBe(false);
  });

  test("the transform emits the eventType and ids the receivers dispatch on", () => {
    expect(IDP_EVENT_TRANSFORM).toContain(
      '"eventType": $substringAfter(type, "gatekeeper.")',
    );
    expect(IDP_EVENT_TRANSFORM).toContain(
      '"organizationId": data.organizationId',
    );
    expect(IDP_EVENT_TRANSFORM).toContain('"userId": data.userId');
  });

  test("the transform forwards the workspace type Aether provisions on", () => {
    // Gatekeeper's organization.created carries data.organizationType
    // ("personal" | "team"); Aether maps it to an individual or team account
    expect(IDP_EVENT_TRANSFORM).toContain(
      '"organizationType": data.organizationType',
    );
  });

  test("Aether's creation subscription matches only organization.created", () => {
    const [created] = aetherSubscriptions({ apiUrl: "https://a", secret: "s" });

    expect(
      matchGlobPattern(
        created?.typePattern ?? "",
        "gatekeeper.organization.created",
      ),
    ).toBe(true);
    expect(
      matchGlobPattern(
        created?.typePattern ?? "",
        "gatekeeper.organization.updated",
      ),
    ).toBe(false);
  });
});

describe("workspace-deletion subscriptions", () => {
  const receiver = (product: string, apiUrl?: string, secret?: string) => ({
    product,
    apiUrl,
    secret,
    receiverSecret: "IDP_WEBHOOK_SECRET",
    purpose: "delete the workspace's data",
  });

  test("each configured product gets workspace deletions at its /webhooks/idp", () => {
    const subs = workspaceDeletionSubscriptions(
      [
        receiver("signet", "https://api.signet.omni.dev/", "s-secret"),
        receiver("halo", "https://api.halo.omni.dev", "h-secret"),
      ],
      () => {},
    );

    expect(subs.map((s) => [s.name, s.targetUrl, s.hmacSecret])).toEqual([
      [
        "signet-idp-organization-deleted",
        "https://api.signet.omni.dev/webhooks/idp",
        "s-secret",
      ],
      [
        "halo-idp-organization-deleted",
        "https://api.halo.omni.dev/webhooks/idp",
        "h-secret",
      ],
    ]);
    for (const sub of subs) {
      expect(sub).toMatchObject({
        sourcePattern: "omni.gatekeeper",
        typePattern: "gatekeeper.organization.deleted",
        signatureHeader: "x-idp-signature",
        payloadMode: "envelope",
        transform: IDP_EVENT_TRANSFORM,
      });
    }
  });

  test("a product missing its URL or secret is left out, with a warning", () => {
    const warnings: string[] = [];
    const subs = workspaceDeletionSubscriptions(
      [
        receiver("myfi", "https://api.myfi.omni.dev", undefined),
        receiver("mantle", undefined, "m-secret"),
      ],
      (message) => warnings.push(message),
    );

    expect(subs).toEqual([]);
    expect(warnings).toEqual([
      "MYFI_API_URL / MYFI_IDP_WEBHOOK_SECRET not set, myfi workspace-deletion delivery disabled",
      "MANTLE_API_URL / MANTLE_IDP_WEBHOOK_SECRET not set, mantle workspace-deletion delivery disabled",
    ]);
  });

  test("a product that bills accounts also gets account deletions", () => {
    const subs = workspaceDeletionSubscriptions(
      [
        receiver("signet", "https://api.signet.omni.dev", "s-secret"),
        {
          ...receiver("halo", "https://api.halo.omni.dev", "h-secret"),
          accountPurpose: "cancel the account's subscriptions",
        },
      ],
      () => {},
    );

    expect(subs.map((s) => [s.name, s.typePattern, s.targetUrl])).toEqual([
      [
        "signet-idp-organization-deleted",
        "gatekeeper.organization.deleted",
        "https://api.signet.omni.dev/webhooks/idp",
      ],
      [
        "halo-idp-organization-deleted",
        "gatekeeper.organization.deleted",
        "https://api.halo.omni.dev/webhooks/idp",
      ],
      [
        "halo-idp-user-deleted",
        "gatekeeper.user.deleted",
        "https://api.halo.omni.dev/webhooks/idp",
      ],
    ]);
  });

  test("a product that acts on departures also gets member removals", () => {
    const subs = workspaceDeletionSubscriptions(
      [
        {
          ...receiver("signet", "https://api.signet.omni.dev", "s-secret"),
          memberPurpose: "revoke the member's API keys",
          accountPurpose: "revoke the account's API keys",
        },
      ],
      () => {},
    );

    expect(subs.map((s) => [s.name, s.typePattern, s.targetUrl])).toEqual([
      [
        "signet-idp-organization-deleted",
        "gatekeeper.organization.deleted",
        "https://api.signet.omni.dev/webhooks/idp",
      ],
      [
        "signet-idp-member-removed",
        "gatekeeper.member.removed",
        "https://api.signet.omni.dev/webhooks/idp",
      ],
      [
        "signet-idp-user-deleted",
        "gatekeeper.user.deleted",
        "https://api.signet.omni.dev/webhooks/idp",
      ],
    ]);
    for (const sub of subs) {
      expect(sub.transform).toBe(IDP_EVENT_TRANSFORM);
    }
  });

  test("Crystal and Halo get account deletions so their subscriptions are canceled, and Signet so its API keys are revoked", () => {
    expect(
      workspaceDeletionReceivers()
        .filter((r) => "accountPurpose" in r)
        .map((r) => r.product),
    ).toEqual(["signet", "crystal", "halo"]);
  });

  test("Signet gets member removals so a departed member's API keys are revoked", () => {
    expect(
      workspaceDeletionReceivers()
        .filter((r) => "memberPurpose" in r)
        .map((r) => r.product),
    ).toEqual(["signet"]);
  });

  test("covers every product that deletes workspace data on this event", () => {
    expect(workspaceDeletionReceivers().map((r) => r.product)).toEqual([
      "herald",
      "signet",
      "myfi",
      "mantle",
      "crystal",
      "halo",
    ]);
  });
});

describe("Herald member subscriptions", () => {
  test("member and account changes go to Herald's /webhooks/idp", () => {
    const subs = heraldMemberSubscriptions({
      apiUrl: "https://api.herald.omni.dev/",
      secret: "h-secret",
    });

    expect(subs.map((s) => [s.name, s.typePattern, s.targetUrl])).toEqual([
      [
        "herald-idp-member-added",
        "gatekeeper.member.added",
        "https://api.herald.omni.dev/webhooks/idp",
      ],
      [
        "herald-idp-member-removed",
        "gatekeeper.member.removed",
        "https://api.herald.omni.dev/webhooks/idp",
      ],
      [
        "herald-idp-user-updated",
        "gatekeeper.user.updated",
        "https://api.herald.omni.dev/webhooks/idp",
      ],
      [
        "herald-idp-user-deleted",
        "gatekeeper.user.deleted",
        "https://api.herald.omni.dev/webhooks/idp",
      ],
    ]);
    for (const sub of subs) {
      expect(sub).toMatchObject({
        sourcePattern: "omni.gatekeeper",
        hmacSecret: "h-secret",
        signatureHeader: "x-idp-signature",
        payloadMode: "envelope",
        transform: IDP_EVENT_TRANSFORM,
      });
    }
  });
});

describe("Crystal workspace identity subscription", () => {
  const sub = crystalOrgUpdatedSubscription({
    apiUrl: "https://api.crystal.omni.dev/",
    secret: "s3cret",
  });

  test("keeps the hand-registered name, so the boot seed updates that row in place", () => {
    expect(sub.name).toBe("crystal-idp-org-updated");
    expect(sub.typePattern).toBe("gatekeeper.organization.updated");
    expect(sub.targetUrl).toBe("https://api.crystal.omni.dev/webhooks/idp");
    expect(sub.payloadMode).toBe("envelope");
    expect(sub.transform).toBe(ORG_IDENTITY_TRANSFORM);
  });

  test("carries the banner and the rest of the workspace identity", () => {
    for (const field of ["name", "slug", "logo", "banner", "organizationType"])
      expect(ORG_IDENTITY_TRANSFORM).toContain(`"${field}": data.${field}`);
    expect(ORG_IDENTITY_TRANSFORM).toContain(
      '"eventType": "organization.updated"',
    );
  });
});
