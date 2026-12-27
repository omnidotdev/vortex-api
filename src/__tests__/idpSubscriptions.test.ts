import { describe, expect, test } from "bun:test";

import jsonata from "jsonata";

import {
  IDP_EVENT_TRANSFORM,
  MEMBER_EVENT_TRANSFORM,
  ORG_DELETED_TRANSFORM,
  ORG_IDENTITY_TRANSFORM,
  aetherSubscriptions,
  arborSubscriptions,
  beaconSubscriptions,
  blinkSubscriptions,
  crystalOrgUpdatedSubscription,
  eyrieSubscriptions,
  fractalSubscriptions,
  gaiaSubscriptions,
  heraldMemberSubscriptions,
  identityDeletionReceivers,
  identityDeletionSubscriptions,
  keystoneHaloSubscriptions,
  keystoneSubscriptions,
  momentSubscriptions,
  runaSubscriptions,
  vortexSubscriptions,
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

  test("Keystone gets Halo's blog changes: entry changes, deleted content types, and deleted stores", () => {
    const subs = keystoneHaloSubscriptions({
      apiUrl: "https://api.keystone.omni.dev",
      secret: "k-secret",
    });

    expect(subs.map((s) => [s.name, s.typePattern])).toEqual([
      ["keystone-halo-entries", "halo.entry.*"],
      ["keystone-halo-content-type-deleted", "halo.content_type.deleted"],
      ["keystone-halo-store-deleted", "halo.store.deleted"],
    ]);
    for (const sub of subs) {
      expect(sub).toMatchObject({
        sourcePattern: "omni.halo",
        targetUrl: "https://api.keystone.omni.dev/webhooks/halo",
        hmacSecret: "k-secret",
        signatureHeader: "x-vortex-signature",
        payloadMode: "envelope",
        transform: null,
      });
    }

    const [entries] = subs;

    for (const type of [
      "halo.entry.created",
      "halo.entry.updated",
      "halo.entry.deleted",
    ]) {
      expect(matchGlobPattern(entries?.typePattern ?? "", type)).toBe(true);
    }
    expect(
      matchGlobPattern(entries?.typePattern ?? "", "halo.media.created"),
    ).toBe(false);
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

  test("Fractal gets workspace and account deletions, workspace updates, and member removals and role changes", () => {
    const subs = fractalSubscriptions({
      apiUrl: "https://api.fractal.omni.dev",
      secret: "f-secret",
    });

    expect(subs.map((sub) => [sub.name, sub.typePattern])).toEqual([
      ["fractal-idp-organization-deleted", "gatekeeper.organization.deleted"],
      ["fractal-idp-member-removed", "gatekeeper.member.removed"],
      ["fractal-idp-user-deleted", "gatekeeper.user.deleted"],
      ["fractal-idp-member-role-changed", "gatekeeper.member.role_changed"],
      ["fractal-idp-organization-updated", "gatekeeper.organization.updated"],
    ]);
    for (const sub of subs) {
      // fractal-api orders a member change against token creation by when it
      // happened, so every delivery carries the flat shape with that time
      expect(sub).toMatchObject({
        sourcePattern: "omni.gatekeeper",
        targetUrl: "https://api.fractal.omni.dev/webhooks/idp",
        hmacSecret: "f-secret",
        signatureHeader: "x-idp-signature",
        payloadMode: "envelope",
        // a rename carries the workspace's new handle (slug)
        transform:
          sub.typePattern === "gatekeeper.organization.updated"
            ? ORG_IDENTITY_TRANSFORM
            : IDP_EVENT_TRANSFORM,
      });
    }
    // a removal's time is when the membership ended, not when it was sent
    expect(IDP_EVENT_TRANSFORM).toContain(
      '"timestamp": $exists(data.removedAt) ? data.removedAt : time',
    );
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

  test("beacon-api also gets account deletions when its URL is set", () => {
    const subs = beaconSubscriptions({
      gatewayUrl: "https://gateway.beacon.omni.dev",
      apiUrl: "https://api.beacon.omni.dev/",
      secret: "b-secret",
    });

    expect(subs).toHaveLength(2);
    expect(subs[1]).toMatchObject({
      name: "beacon-api-idp-user-deleted",
      sourcePattern: "omni.gatekeeper",
      typePattern: "gatekeeper.user.deleted",
      targetUrl: "https://api.beacon.omni.dev/webhooks/idp",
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

  test("Moment gets account deletions only", () => {
    const subs = momentSubscriptions({
      apiUrl: "https://api.moment.omni.dev/",
      secret: "m-secret",
    });

    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      name: "moment-idp-user-deleted",
      sourcePattern: "omni.gatekeeper",
      typePattern: "gatekeeper.user.deleted",
      targetUrl: "https://api.moment.omni.dev/webhooks/idp",
      hmacSecret: "m-secret",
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

describe("Arbor identity subscriptions", () => {
  const subs = arborSubscriptions({
    apiUrl: "https://api.arbor.omni.dev/",
    secret: "arbor-secret",
  });
  const byType = (type: string) => subs.find((s) => s.typePattern === type);

  test("Arbor gets workspace deletions, member departures, and account deletions at its /webhooks/idp", () => {
    expect(subs.map((s) => [s.name, s.typePattern])).toEqual([
      ["arbor-idp-org-deleted", "gatekeeper.organization.deleted"],
      ["arbor-idp-member-removed", "gatekeeper.member.removed"],
      ["arbor-idp-user-deleted", "gatekeeper.user.deleted"],
    ]);
    for (const sub of subs) {
      expect(sub).toMatchObject({
        sourcePattern: "omni.gatekeeper",
        targetUrl: "https://api.arbor.omni.dev/webhooks/idp",
        hmacSecret: "arbor-secret",
        signatureHeader: "x-idp-signature",
        payloadMode: "envelope",
      });
    }
  });

  test("keeps the hand-registered names, so the boot seed updates those rows in place", () => {
    const names = subs.map((s) => s.name);

    expect(names).toContain("arbor-idp-org-deleted");
    expect(names).toContain("arbor-idp-user-deleted");
  });

  test("a workspace deletion carries the deletedAt arbor-api stamps on the workspace", () => {
    // arbor-api soft-deletes with new Date(deletedAt), which fails without
    // one, and Gatekeeper's event carries none, so it comes from the event time
    expect(byType("gatekeeper.organization.deleted")?.transform).toBe(
      ORG_DELETED_TRANSFORM,
    );
    expect(ORG_DELETED_TRANSFORM).toContain(
      '"eventType": "organization.deleted"',
    );
    expect(ORG_DELETED_TRANSFORM).toContain(
      '"organizationId": data.organizationId',
    );
    expect(ORG_DELETED_TRANSFORM).toContain('"deletedAt": time');
    expect(IDP_EVENT_TRANSFORM).not.toContain("deletedAt");
  });

  test("a member removal and an account deletion carry the ids arbor-api acts on", () => {
    // member.removed needs the workspace and the member; user.deleted the account
    expect(byType("gatekeeper.member.removed")?.transform).toBe(
      IDP_EVENT_TRANSFORM,
    );
    expect(byType("gatekeeper.user.deleted")?.transform).toBe(
      IDP_EVENT_TRANSFORM,
    );
  });

  test("each matches its own event type and nothing broader", () => {
    const cases: [string, string[]][] = [
      [
        "gatekeeper.organization.deleted",
        [
          "gatekeeper.organization.deletion_scheduled",
          "gatekeeper.organization.updated",
        ],
      ],
      [
        "gatekeeper.member.removed",
        ["gatekeeper.member.added", "gatekeeper.member.role_changed"],
      ],
      [
        "gatekeeper.user.deleted",
        ["gatekeeper.user.created", "gatekeeper.user.updated"],
      ],
    ];

    for (const [type, others] of cases) {
      const pattern = byType(type)?.typePattern ?? "";
      expect(matchGlobPattern(pattern, type)).toBe(true);
      for (const other of others)
        expect(matchGlobPattern(pattern, other)).toBe(false);
    }
  });
});

/**
 * Render a subscription's body the way vortex-worker builds it for
 * `payloadMode: "envelope"`: the CloudEvents envelope, then the transform
 */
const renderEnvelope = async (
  transform: string | null | undefined,
  event: { type: string; data: Record<string, unknown> },
) => {
  const envelope = {
    specversion: "1.0",
    id: "evt-1",
    type: event.type,
    source: "omni.gatekeeper",
    subject: "subject-1",
    time: "2026-12-24T12:00:00.000Z",
    data: event.data,
    organizationid: "omni-org",
    correlationid: "corr-1",
  };
  const rendered = transform
    ? await jsonata(transform).evaluate(envelope)
    : envelope;

  // the worker sends JSON.stringify of the result, so compare what arrives
  return JSON.parse(JSON.stringify(rendered));
};

describe("Blink and Gaia identity subscriptions", () => {
  const blink = blinkSubscriptions({
    apiUrl: "https://api.blink.omni.dev/",
    secret: "blink-secret",
  });
  const gaia = gaiaSubscriptions({
    apiUrl: "https://api.gaia.omni.dev",
    secret: "gaia-secret",
  });
  const find = (subs: typeof gaia, type: string) =>
    subs.find((s) => s.typePattern === type);

  const products = [
    {
      product: "blink",
      subs: blink,
      apiUrl: "https://api.blink.omni.dev",
      secret: "blink-secret",
      types: ["gatekeeper.organization.deleted", "gatekeeper.user.deleted"],
    },
    {
      product: "gaia",
      subs: gaia,
      apiUrl: "https://api.gaia.omni.dev",
      secret: "gaia-secret",
      types: ["gatekeeper.organization.deleted", "gatekeeper.user.deleted"],
    },
  ];

  for (const { product, subs, apiUrl, secret, types } of products) {
    test(`${product}'s identity deliveries go to its /webhooks/idp, signed x-idp-signature`, () => {
      expect(subs.map((s) => [s.name, s.typePattern])).toEqual(
        types.map((type) => [
          `${product}-idp-${type.replace(/^gatekeeper\./, "").replace(/\./g, "-")}`,
          type,
        ]),
      );
      for (const sub of subs) {
        expect(sub).toMatchObject({
          sourcePattern: "omni.gatekeeper",
          targetUrl: `${apiUrl}/webhooks/idp`,
          hmacSecret: secret,
          signatureHeader: "x-idp-signature",
          payloadMode: "envelope",
        });
      }
    });

    test(`${product}'s workspace deletion arrives flat, as its receiver switches on`, async () => {
      expect(
        await renderEnvelope(
          find(subs, "gatekeeper.organization.deleted")?.transform,
          {
            type: "gatekeeper.organization.deleted",
            data: { organizationId: "gk-org-1" },
          },
        ),
      ).toMatchObject({
        eventType: "organization.deleted",
        organizationId: "gk-org-1",
        timestamp: "2026-12-24T12:00:00.000Z",
      });
    });

    test(`${product}'s subscriptions match their own event types and nothing broader`, () => {
      const others: Record<string, string[]> = {
        "gatekeeper.organization.deleted": [
          "gatekeeper.organization.deletion_scheduled",
          "gatekeeper.organization.updated",
        ],
        "gatekeeper.user.deleted": [
          "gatekeeper.user.created",
          "gatekeeper.user.updated",
        ],
      };

      for (const type of types) {
        const pattern = find(subs, type)?.typePattern ?? "";
        expect(matchGlobPattern(pattern, type)).toBe(true);
        for (const other of others[type] ?? [])
          expect(matchGlobPattern(pattern, other)).toBe(false);
      }
    });
  }

  test("blink's account deletion says it keeps the account's pages rather than deleting them", () => {
    // blink-api's user.deleted detaches pages and moves them to a neutral
    // address; only the account's QR codes and user row are deleted
    expect(find(blink, "gatekeeper.user.deleted")?.description).toBe(
      "Deliver gatekeeper.user.deleted to blink to keep the pages the account made with their workspaces, moved to a neutral address with links to them retargeted, and delete its QR codes and user",
    );
  });

  // blink-api refuses a userId that is not a uuid, so the id must arrive as sent
  for (const { product, subs, userId } of [
    {
      product: "blink",
      subs: blink,
      userId: "0b6f4c2e-8a1d-4e5f-9c3b-7d2a1e6f8b90",
    },
    { product: "gaia", subs: gaia, userId: "gk-user-1" },
  ]) {
    test(`${product}'s account deletion arrives as the flat body its receiver switches on`, async () => {
      const sub = find(subs, "gatekeeper.user.deleted");

      expect(sub?.transform).toBe(IDP_EVENT_TRANSFORM);
      expect(
        await renderEnvelope(sub?.transform, {
          type: "gatekeeper.user.deleted",
          data: { userId },
        }),
      ).toEqual({
        eventType: "user.deleted",
        userId,
        timestamp: "2026-12-24T12:00:00.000Z",
      });
    });
  }

  test("gaia's workspace deletion carries deletedAt, since gaia-api soft-deletes with new Date(deletedAt)", async () => {
    const sub = find(gaia, "gatekeeper.organization.deleted");

    expect(sub?.transform).toBe(ORG_DELETED_TRANSFORM);
    expect(
      await renderEnvelope(sub?.transform, {
        type: "gatekeeper.organization.deleted",
        data: { organizationId: "gk-org-1" },
      }),
    ).toEqual({
      eventType: "organization.deleted",
      organizationId: "gk-org-1",
      deletedAt: "2026-12-24T12:00:00.000Z",
      timestamp: "2026-12-24T12:00:00.000Z",
    });
  });
});

describe("Vortex's own identity subscriptions", () => {
  const subs = vortexSubscriptions({
    apiUrl: "https://api.vortex.omni.dev/",
    secret: "vortex-idp-secret",
  });

  test("Vortex gets member removals, role changes, and workspace and account deletions at its own /webhooks/idp", () => {
    expect(subs.map((s) => [s.name, s.typePattern])).toEqual([
      ["vortex-idp-member-removed", "gatekeeper.member.removed"],
      ["vortex-idp-member-role-changed", "gatekeeper.member.role_changed"],
      ["vortex-idp-organization-deleted", "gatekeeper.organization.deleted"],
      ["vortex-idp-user-deleted", "gatekeeper.user.deleted"],
    ]);
    for (const sub of subs.slice(0, 2)) {
      expect(sub).toMatchObject({
        sourcePattern: "omni.gatekeeper",
        targetUrl: "https://api.vortex.omni.dev/webhooks/idp",
        hmacSecret: "vortex-idp-secret",
        signatureHeader: "x-idp-signature",
        payloadMode: "envelope",
        transform: MEMBER_EVENT_TRANSFORM,
      });
    }
  });

  test("workspace deletions arrive with the workspace and when it was deleted, signed like the rest", async () => {
    const sub = subs.find((s) => s.name === "vortex-idp-organization-deleted");
    expect(sub).toMatchObject({
      sourcePattern: "omni.gatekeeper",
      typePattern: "gatekeeper.organization.deleted",
      targetUrl: "https://api.vortex.omni.dev/webhooks/idp",
      hmacSecret: "vortex-idp-secret",
      signatureHeader: "x-idp-signature",
      payloadMode: "envelope",
      transform: ORG_DELETED_TRANSFORM,
    });
    expect(
      matchGlobPattern(
        sub?.typePattern ?? "",
        "gatekeeper.organization.deleted",
      ),
    ).toBe(true);
    expect(
      matchGlobPattern(
        sub?.typePattern ?? "",
        "gatekeeper.organization.updated",
      ),
    ).toBe(false);
    expect(
      await jsonata(ORG_DELETED_TRANSFORM).evaluate({
        type: "gatekeeper.organization.deleted",
        time: "2026-12-25T12:00:00.000Z",
        data: { organizationId: "gk-org-1" },
      }),
    ).toEqual({
      eventType: "organization.deleted",
      organizationId: "gk-org-1",
      deletedAt: "2026-12-25T12:00:00.000Z",
      timestamp: "2026-12-25T12:00:00.000Z",
    });
  });

  test("account deletions arrive in the flat shape the receiver reads, signed like the rest", () => {
    const userDeleted = subs.find((s) => s.name === "vortex-idp-user-deleted");
    expect(userDeleted).toMatchObject({
      name: "vortex-idp-user-deleted",
      sourcePattern: "omni.gatekeeper",
      typePattern: "gatekeeper.user.deleted",
      targetUrl: "https://api.vortex.omni.dev/webhooks/idp",
      hmacSecret: "vortex-idp-secret",
      signatureHeader: "x-idp-signature",
      payloadMode: "envelope",
      transform: IDP_EVENT_TRANSFORM,
    });
    expect(
      matchGlobPattern(
        userDeleted?.typePattern ?? "",
        "gatekeeper.user.deleted",
      ),
    ).toBe(true);
    expect(
      matchGlobPattern(
        userDeleted?.typePattern ?? "",
        "gatekeeper.user.updated",
      ),
    ).toBe(false);
  });

  test("the account deletion transform gives the receiver its event type and user", async () => {
    expect(
      await jsonata(IDP_EVENT_TRANSFORM).evaluate({
        type: "gatekeeper.user.deleted",
        time: "2026-12-25T12:00:00.000Z",
        data: { userId: "8a1f8f3e-2f4a-4c55-9a3e-0b6b9d1c2e3f" },
      }),
    ).toEqual({
      eventType: "user.deleted",
      userId: "8a1f8f3e-2f4a-4c55-9a3e-0b6b9d1c2e3f",
      timestamp: "2026-12-25T12:00:00.000Z",
    });
  });

  test("the membership transform carries what the handlers read, with the event time", () => {
    // member.removed reads the workspace, the member, and the time it happened;
    // member.role_changed the new role; member.added the role
    for (const field of [
      '"eventType": $substringAfter(type, "gatekeeper.")',
      '"organizationId": data.organizationId',
      '"userId": data.userId',
      '"role": data.role',
      '"oldRole": data.oldRole',
      '"newRole": data.newRole',
      // when it happened, not when it was delivered, so late deliveries are
      // ordered (lib/idp/eventTransforms.test.ts evaluates it)
      '"timestamp": $exists(data.removedAt) ? data.removedAt : time',
    ]) {
      expect(MEMBER_EVENT_TRANSFORM).toContain(field);
    }
    expect(MEMBER_EVENT_TRANSFORM).not.toContain("$now()");
  });

  test("each matches its own event type and nothing broader", () => {
    const removed = subs[0]?.typePattern ?? "";
    const roleChanged = subs[1]?.typePattern ?? "";

    expect(matchGlobPattern(removed, "gatekeeper.member.removed")).toBe(true);
    expect(matchGlobPattern(removed, "gatekeeper.member.added")).toBe(false);
    expect(
      matchGlobPattern(roleChanged, "gatekeeper.member.role_changed"),
    ).toBe(true);
    expect(matchGlobPattern(roleChanged, "gatekeeper.member.removed")).toBe(
      false,
    );
  });
});

describe("Runa membership subscriptions", () => {
  const subs = runaSubscriptions({
    apiUrl: "https://api.runa.omni.dev/",
    secret: "runa-idp-secret",
  });

  test("Runa gets every membership event at its /webhooks/idp, in one row", () => {
    expect(subs).toEqual([
      {
        // the hand-registered name, so the boot seed updates that row in place
        name: "runa-idp-member-events",
        description: expect.stringContaining("gatekeeper.member.*"),
        sourcePattern: "omni.gatekeeper",
        typePattern: "gatekeeper.member.*",
        targetUrl: "https://api.runa.omni.dev/webhooks/idp",
        hmacSecret: "runa-idp-secret",
        signatureHeader: "x-idp-signature",
        payloadMode: "envelope",
        transform: MEMBER_EVENT_TRANSFORM,
      },
    ]);
  });

  test("matches each membership event runa-api handles, and nothing else", () => {
    const pattern = subs[0]?.typePattern ?? "";

    for (const type of [
      "gatekeeper.member.added",
      "gatekeeper.member.removed",
      "gatekeeper.member.role_changed",
    ])
      expect(matchGlobPattern(pattern, type)).toBe(true);
    for (const type of [
      "gatekeeper.organization.deleted",
      "gatekeeper.user.deleted",
    ])
      expect(matchGlobPattern(pattern, type)).toBe(false);
  });
});

describe("Runa, Backfeed and Synapse deletion subscriptions", () => {
  const receivers = identityDeletionReceivers().map((receiver) => ({
    ...receiver,
    apiUrl: `https://api.${receiver.product}.omni.dev/`,
    secret: `${receiver.product}-idp-secret`,
  }));
  const subs = identityDeletionSubscriptions(receivers);

  test("each gets workspace and account deletions, under the hand-registered names", () => {
    expect(subs).toEqual(
      ["runa", "backfeed", "synapse"].flatMap((product) =>
        [
          {
            name: `${product}-idp-org-deleted`,
            typePattern: "gatekeeper.organization.deleted",
            transform: ORG_DELETED_TRANSFORM,
          },
          {
            name: `${product}-idp-user-deleted`,
            typePattern: "gatekeeper.user.deleted",
            transform: IDP_EVENT_TRANSFORM,
          },
        ].map((row) => ({
          ...row,
          description: expect.stringContaining(
            `${row.typePattern} to ${product}`,
          ),
          sourcePattern: "omni.gatekeeper",
          targetUrl: `https://api.${product}.omni.dev/webhooks/idp`,
          hmacSecret: `${product}-idp-secret`,
          signatureHeader: "x-idp-signature",
          payloadMode: "envelope",
        })),
      ),
    );
  });

  test("a product missing its URL or secret is left out, with a warning", () => {
    const warnings: string[] = [];
    const partial = identityDeletionSubscriptions(
      receivers.map((receiver) => {
        if (receiver.product === "backfeed")
          return { ...receiver, secret: undefined };
        if (receiver.product === "synapse")
          return { ...receiver, apiUrl: undefined };
        return receiver;
      }),
      (message) => warnings.push(message),
    );

    expect(partial.map((sub) => sub.name)).toEqual([
      "runa-idp-org-deleted",
      "runa-idp-user-deleted",
    ]);
    expect(warnings).toEqual([
      expect.stringContaining("BACKFEED_IDP_WEBHOOK_SECRET"),
      expect.stringContaining("SYNAPSE_IDP_WEBHOOK_SECRET"),
    ]);
  });
});

describe("workspace-deletion subscriptions", () => {
  /** Products whose /webhooks/idp deletes a deleted account's data too */
  const ACCOUNT_DATA_PRODUCTS = [
    "trellis",
    "resonance",
    "grove",
    "lyra",
    "mastic",
    "aura",
    "blossom",
    "firefly",
  ];

  /**
   * Nano, Manifold and Channel, which also delete a deleted account's data,
   * each with the secret its /webhooks/idp verifies
   */
  const NANO_MANIFOLD_CHANNEL = [
    ["nano", "AUTH_WEBHOOK_SECRET"],
    ["manifold", "AUTH_WEBHOOK_SECRET"],
    ["channel", "IDP_WEBHOOK_SECRET"],
  ] as const;

  const NANO_MANIFOLD_CHANNEL_PRODUCTS = NANO_MANIFOLD_CHANNEL.map(
    ([product]) => product,
  );

  /** Four more with account data, each verifying its AUTH_WEBHOOK_SECRET */
  const ASPEN_PRISM_LAUNCHPAD_FACET = ["aspen", "prism", "launchpad", "facet"];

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

  test("Crystal and Halo get account deletions so their subscriptions are canceled, Signet and Halcyon so their API keys are revoked, Mantle so the account leaves Omni's partner program, Chronicle so the account is cleared from its audit events, and fifteen more products so the account's data is deleted", () => {
    expect(
      workspaceDeletionReceivers()
        .filter((r) => "accountPurpose" in r)
        .map((r) => r.product),
    ).toEqual([
      "signet",
      "mantle",
      "crystal",
      "halo",
      "halcyon",
      "chronicle",
      ...ACCOUNT_DATA_PRODUCTS,
      ...NANO_MANIFOLD_CHANNEL_PRODUCTS,
      ...ASPEN_PRISM_LAUNCHPAD_FACET,
    ]);
  });

  test("Mantle gets account deletions at its /webhooks/idp, alongside workspace deletions, verified with its IDP_WEBHOOK_SECRET", () => {
    const mantle = workspaceDeletionReceivers().find(
      (r) => r.product === "mantle",
    );
    expect(mantle).toMatchObject({ receiverSecret: "IDP_WEBHOOK_SECRET" });

    const subs = workspaceDeletionSubscriptions(
      [
        {
          ...receiver("mantle", "https://api.mantle.omni.dev/", "m-secret"),
          purpose: mantle?.purpose ?? "",
          accountPurpose: mantle?.accountPurpose,
        },
      ],
      () => {},
    );

    expect(
      subs.map((s) => [s.name, s.typePattern, s.targetUrl, s.hmacSecret]),
    ).toEqual([
      [
        "mantle-idp-organization-deleted",
        "gatekeeper.organization.deleted",
        "https://api.mantle.omni.dev/webhooks/idp",
        "m-secret",
      ],
      [
        "mantle-idp-user-deleted",
        "gatekeeper.user.deleted",
        "https://api.mantle.omni.dev/webhooks/idp",
        "m-secret",
      ],
    ]);
    for (const sub of subs) {
      expect(sub).toMatchObject({
        sourcePattern: "omni.gatekeeper",
        signatureHeader: "x-idp-signature",
        payloadMode: "envelope",
        transform: IDP_EVENT_TRANSFORM,
      });
    }
  });

  test("Signet, Halo and Halcyon get member removals so a departed member's API keys and store ownership are revoked", () => {
    expect(
      workspaceDeletionReceivers()
        .filter((r) => "memberPurpose" in r)
        .map((r) => r.product),
    ).toEqual(["signet", "halo", "halcyon"]);
  });

  test("covers every product that deletes workspace data on this event", () => {
    expect(workspaceDeletionReceivers().map((r) => r.product)).toEqual([
      "herald",
      "signet",
      "myfi",
      "mantle",
      "crystal",
      "halo",
      "halcyon",
      "chronicle",
      ...ACCOUNT_DATA_PRODUCTS,
      ...NANO_MANIFOLD_CHANNEL_PRODUCTS,
      ...ASPEN_PRISM_LAUNCHPAD_FACET,
    ]);
  });

  test("Chronicle gets workspace and account deletions at its /webhooks/idp, verified with its IDP_WEBHOOK_SECRET", () => {
    const chronicle = workspaceDeletionReceivers().find(
      (r) => r.product === "chronicle",
    );

    expect(chronicle).toMatchObject({
      receiverSecret: "IDP_WEBHOOK_SECRET",
      purpose: "delete the workspace's audit log and activity events",
      accountPurpose:
        "clear the account's name, email, IP address, and user agent from the events it performed",
    });

    const subs = workspaceDeletionSubscriptions(
      [
        {
          ...receiver(
            "chronicle",
            "https://api.chronicle.omni.dev/",
            "ch-secret",
          ),
          purpose: chronicle?.purpose ?? "",
          accountPurpose: chronicle?.accountPurpose,
        },
      ],
      () => {},
    );

    expect(
      subs.map((s) => [
        s.name,
        s.sourcePattern,
        s.typePattern,
        s.targetUrl,
        s.hmacSecret,
        s.signatureHeader,
      ]),
    ).toEqual([
      [
        "chronicle-idp-organization-deleted",
        "omni.gatekeeper",
        "gatekeeper.organization.deleted",
        "https://api.chronicle.omni.dev/webhooks/idp",
        "ch-secret",
        "x-idp-signature",
      ],
      [
        "chronicle-idp-user-deleted",
        "omni.gatekeeper",
        "gatekeeper.user.deleted",
        "https://api.chronicle.omni.dev/webhooks/idp",
        "ch-secret",
        "x-idp-signature",
      ],
    ]);
    // The flat shape chronicle-api dispatches on (`userId` for an account)
    for (const sub of subs) {
      expect(sub.transform).toBe(IDP_EVENT_TRANSFORM);
    }
  });

  test("Chronicle is left out, with a warning, until its identity webhook secret is set", () => {
    const warnings: string[] = [];
    const subs = workspaceDeletionSubscriptions(
      [receiver("chronicle", "https://api.chronicle.omni.dev", undefined)],
      (message) => warnings.push(message),
    );

    expect(subs).toEqual([]);
    expect(warnings).toEqual([
      "CHRONICLE_API_URL / CHRONICLE_IDP_WEBHOOK_SECRET not set, chronicle workspace-deletion delivery disabled",
    ]);
  });

  test("Halcyon gets workspace deletions, member removals and account deletions at its /webhooks/idp, verified with its IDP_WEBHOOK_SECRET", () => {
    const halcyon = workspaceDeletionReceivers().find(
      (r) => r.product === "halcyon",
    );

    expect(halcyon).toMatchObject({
      receiverSecret: "IDP_WEBHOOK_SECRET",
      purpose:
        "delete the workspace's saved sites, audits, findings, fixes, and usage records",
      memberPurpose:
        "revoke the API keys a removed member created for the workspace",
      accountPurpose: "revoke every API key the deleted account created",
    });

    const subs = workspaceDeletionSubscriptions(
      [
        {
          ...receiver("halcyon", "https://api.halcyon.omni.dev", "hc-secret"),
          purpose: halcyon?.purpose ?? "",
          memberPurpose: halcyon?.memberPurpose,
          accountPurpose: halcyon?.accountPurpose,
        },
      ],
      () => {},
    );

    expect(
      subs.map((s) => [s.name, s.typePattern, s.targetUrl, s.hmacSecret]),
    ).toEqual([
      [
        "halcyon-idp-organization-deleted",
        "gatekeeper.organization.deleted",
        "https://api.halcyon.omni.dev/webhooks/idp",
        "hc-secret",
      ],
      [
        "halcyon-idp-member-removed",
        "gatekeeper.member.removed",
        "https://api.halcyon.omni.dev/webhooks/idp",
        "hc-secret",
      ],
      [
        "halcyon-idp-user-deleted",
        "gatekeeper.user.deleted",
        "https://api.halcyon.omni.dev/webhooks/idp",
        "hc-secret",
      ],
    ]);
    // The flat shape halcyon-api dispatches on, with the removal time
    for (const sub of subs) {
      expect(sub.transform).toBe(IDP_EVENT_TRANSFORM);
    }
  });

  test("Halcyon is left out, with a warning, until its URL and secret are set", () => {
    const warnings: string[] = [];
    const subs = workspaceDeletionSubscriptions(
      [
        receiver("halcyon", undefined, undefined),
        receiver("halcyon", "https://api.halcyon.omni.dev", undefined),
      ],
      (message) => warnings.push(message),
    );

    expect(subs).toEqual([]);
    expect(warnings).toEqual([
      "HALCYON_API_URL / HALCYON_IDP_WEBHOOK_SECRET not set, halcyon workspace-deletion delivery disabled",
      "HALCYON_API_URL / HALCYON_IDP_WEBHOOK_SECRET not set, halcyon workspace-deletion delivery disabled",
    ]);
  });
  test("Trellis, Resonance, Grove, Lyra, Mastic, Aura, Blossom and Firefly get workspace and account deletions at their /webhooks/idp, verified with their AUTH_WEBHOOK_SECRET", () => {
    for (const product of ACCOUNT_DATA_PRODUCTS) {
      const found = workspaceDeletionReceivers().find(
        (r) => r.product === product,
      );

      expect(found).toMatchObject({ receiverSecret: "AUTH_WEBHOOK_SECRET" });
      expect(found?.purpose).toBeTruthy();
      expect(found?.accountPurpose).toBeTruthy();
      expect(found).not.toHaveProperty("memberPurpose");

      const subs = workspaceDeletionSubscriptions(
        [
          {
            ...receiver(product, `https://api.${product}.omni.dev/`, "secret"),
            receiverSecret: "AUTH_WEBHOOK_SECRET",
            purpose: found?.purpose ?? "",
            accountPurpose: found?.accountPurpose,
          },
        ],
        () => {},
      );

      expect(
        subs.map((s) => [s.name, s.typePattern, s.targetUrl, s.hmacSecret]),
      ).toEqual([
        [
          `${product}-idp-organization-deleted`,
          "gatekeeper.organization.deleted",
          `https://api.${product}.omni.dev/webhooks/idp`,
          "secret",
        ],
        [
          `${product}-idp-user-deleted`,
          "gatekeeper.user.deleted",
          `https://api.${product}.omni.dev/webhooks/idp`,
          "secret",
        ],
      ]);
      for (const sub of subs) {
        expect(sub).toMatchObject({
          sourcePattern: "omni.gatekeeper",
          signatureHeader: "x-idp-signature",
          payloadMode: "envelope",
          transform: IDP_EVENT_TRANSFORM,
        });
      }
    }
  });

  test("each of those eight is left out, with a warning, until its URL and secret are set", () => {
    const warnings: string[] = [];
    const subs = workspaceDeletionSubscriptions(
      ACCOUNT_DATA_PRODUCTS.map((product) => ({
        ...receiver(product, `https://api.${product}.omni.dev`, undefined),
        accountPurpose: "delete the account's data",
      })),
      (message) => warnings.push(message),
    );

    expect(subs).toEqual([]);
    expect(warnings).toEqual(
      ACCOUNT_DATA_PRODUCTS.map((product) => {
        const name = product.toUpperCase();
        return `${name}_API_URL / ${name}_IDP_WEBHOOK_SECRET not set, ${product} workspace-deletion delivery disabled`;
      }),
    );
  });

  test("Nano, Manifold and Channel get workspace and account deletions at their /webhooks/idp, verified with the secret each one reads", () => {
    for (const [product, receiverSecret] of NANO_MANIFOLD_CHANNEL) {
      const found = workspaceDeletionReceivers().find(
        (r) => r.product === product,
      );

      expect(found).toMatchObject({ receiverSecret });
      expect(found?.purpose).toBeTruthy();
      expect(found?.accountPurpose).toBeTruthy();
      expect(found).not.toHaveProperty("memberPurpose");

      const subs = workspaceDeletionSubscriptions(
        [
          {
            ...receiver(product, `https://api.${product}.omni.dev/`, "secret"),
            receiverSecret,
            purpose: found?.purpose ?? "",
            accountPurpose: found?.accountPurpose,
          },
        ],
        () => {},
      );

      expect(
        subs.map((s) => [s.name, s.typePattern, s.targetUrl, s.hmacSecret]),
      ).toEqual([
        [
          `${product}-idp-organization-deleted`,
          "gatekeeper.organization.deleted",
          `https://api.${product}.omni.dev/webhooks/idp`,
          "secret",
        ],
        [
          `${product}-idp-user-deleted`,
          "gatekeeper.user.deleted",
          `https://api.${product}.omni.dev/webhooks/idp`,
          "secret",
        ],
      ]);
      for (const sub of subs) {
        expect(sub).toMatchObject({
          sourcePattern: "omni.gatekeeper",
          signatureHeader: "x-idp-signature",
          payloadMode: "envelope",
          transform: IDP_EVENT_TRANSFORM,
        });
      }
    }
  });

  test("Nano, Manifold and Channel are each left out, with a warning, until its URL and secret are set", () => {
    const warnings: string[] = [];
    const subs = workspaceDeletionSubscriptions(
      NANO_MANIFOLD_CHANNEL.map(([product, receiverSecret]) => ({
        ...receiver(product, undefined, "secret"),
        receiverSecret,
        accountPurpose: "delete the account's data",
      })),
      (message) => warnings.push(message),
    );

    expect(subs).toEqual([]);
    expect(warnings).toEqual([
      "NANO_API_URL / NANO_IDP_WEBHOOK_SECRET not set, nano workspace-deletion delivery disabled",
      "MANIFOLD_API_URL / MANIFOLD_IDP_WEBHOOK_SECRET not set, manifold workspace-deletion delivery disabled",
      "CHANNEL_API_URL / CHANNEL_IDP_WEBHOOK_SECRET not set, channel workspace-deletion delivery disabled",
    ]);
  });

  test("Aspen, Prism, Launchpad and Facet get workspace and account deletions at their /webhooks/idp, verified with their AUTH_WEBHOOK_SECRET", () => {
    for (const product of ASPEN_PRISM_LAUNCHPAD_FACET) {
      const found = workspaceDeletionReceivers().find(
        (r) => r.product === product,
      );
      expect(found).toMatchObject({ receiverSecret: "AUTH_WEBHOOK_SECRET" });
      expect(found?.purpose).toBeTruthy();
      expect(found?.accountPurpose).toBeTruthy();
      expect(found).not.toHaveProperty("memberPurpose");

      const subs = workspaceDeletionSubscriptions(
        [
          {
            ...receiver(product, `https://api.${product}.omni.dev/`, "secret"),
            purpose: found?.purpose ?? "",
            accountPurpose: found?.accountPurpose,
          },
        ],
        () => {},
      );

      expect(subs.map((s) => [s.name, s.typePattern])).toEqual([
        [
          `${product}-idp-organization-deleted`,
          "gatekeeper.organization.deleted",
        ],
        [`${product}-idp-user-deleted`, "gatekeeper.user.deleted"],
      ]);
      for (const sub of subs)
        expect(sub).toMatchObject({
          sourcePattern: "omni.gatekeeper",
          targetUrl: `https://api.${product}.omni.dev/webhooks/idp`,
          hmacSecret: "secret",
          signatureHeader: "x-idp-signature",
          payloadMode: "envelope",
          transform: IDP_EVENT_TRANSFORM,
        });
    }
  });

  test("Aspen, Prism, Launchpad and Facet get no subscription until both the URL and the secret are set", () => {
    for (const product of ASPEN_PRISM_LAUNCHPAD_FACET) {
      const url = `https://api.${product}.omni.dev`;
      const name = product.toUpperCase();
      const warnings: string[] = [];
      const subs = workspaceDeletionSubscriptions(
        [
          receiver(product, url, undefined),
          receiver(product, undefined, "secret"),
          // what an unset value in .env.local.template reads as
          receiver(product, url, ""),
        ].map((r) => ({ ...r, accountPurpose: "delete the account's data" })),
        (message) => warnings.push(message),
      );

      expect(subs).toEqual([]);
      expect(warnings).toEqual(
        Array(3).fill(
          `${name}_API_URL / ${name}_IDP_WEBHOOK_SECRET not set, ${product} workspace-deletion delivery disabled`,
        ),
      );
    }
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
