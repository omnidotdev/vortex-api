import { describe, expect, test } from "bun:test";

import {
  consentSourcesSubscriptions,
  mantleHeraldOptOutSubscription,
  mantleHeraldRemovalSubscription,
  mantleHeraldSignupSubscription,
  mantleKeystoneFormSubscription,
  mantleSignetDocumentsSubscriptions,
  upsertSeededSubscription,
} from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";
import {
  isValidCondition,
  matchesCondition,
} from "lib/subscriptions/condition";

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

  test("delivers only form submissions Mantle can read back", () => {
    const { condition } = mantleKeystoneFormSubscription({
      apiUrl: "https://api.mantle.omni.dev",
      secret: "keystone-secret",
    });

    expect(isValidCondition(condition)).toBe(true);
    expect(
      matchesCondition(condition, {
        type: "keystone.form.submitted",
        data: { organizationId: "org-1", submissionId: "sub-1" },
      }),
    ).toBe(true);
    expect(
      matchesCondition(condition, { data: { organizationId: "org-1" } }),
    ).toBe(false);
    expect(
      matchesCondition(condition, {
        data: { organizationId: "", submissionId: "sub-1" },
      }),
    ).toBe(false);
  });

  test("delivers only sign-ups through a Keystone newsletter form", () => {
    const { condition } = mantleHeraldSignupSubscription({
      apiUrl: "https://api.mantle.omni.dev",
      secret: "herald-secret",
    });

    expect(isValidCondition(condition)).toBe(true);
    expect(
      matchesCondition(condition, { data: { signupIntegration: "keystone" } }),
    ).toBe(true);
    for (const data of [
      { signupIntegration: "blink" },
      { signupIntegration: null },
      {},
    ])
      expect(matchesCondition(condition, { data })).toBe(false);
  });

  test("delivers only the unsubscribes Mantle acts on", () => {
    const { condition } = mantleHeraldOptOutSubscription({
      apiUrl: "https://api.mantle.omni.dev",
      secret: "herald-secret",
    });

    expect(isValidCondition(condition)).toBe(true);
    expect(
      matchesCondition(condition, { data: { audienceSource: "mantle" } }),
    ).toBe(true);
    expect(
      matchesCondition(condition, { data: { signupIntegration: "keystone" } }),
    ).toBe(true);
    for (const data of [
      { signupIntegration: "blink" },
      { audienceSource: null },
      {},
    ])
      expect(matchesCondition(condition, { data })).toBe(false);
  });

  test("delivers removals from a Keystone newsletter to the Herald events webhook", () => {
    const sub = mantleHeraldRemovalSubscription({
      apiUrl: "https://api.mantle.omni.dev/",
      secret: "herald-secret",
    });

    expect(sub).toMatchObject({
      name: "mantle-herald-removals",
      sourcePattern: "omni.herald",
      typePattern: "herald.contact.removed",
      targetUrl: "https://api.mantle.omni.dev/webhooks/herald-events",
      hmacSecret: "herald-secret",
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    });
    expect(matchGlobPattern(sub.typePattern, "herald.contact.removed")).toBe(
      true,
    );
    for (const type of [
      "herald.contact.created",
      "herald.contact.unsubscribed",
    ])
      expect(matchGlobPattern(sub.typePattern, type)).toBe(false);

    expect(isValidCondition(sub.condition)).toBe(true);
    expect(
      matchesCondition(sub.condition, {
        type: "herald.contact.removed",
        data: { signupIntegration: "keystone" },
      }),
    ).toBe(true);
    for (const data of [
      { signupIntegration: "blink" },
      { signupIntegration: null },
      {},
    ])
      expect(matchesCondition(sub.condition, { data })).toBe(false);
  });

  test("a removal never reaches the consent ledger, since it is not an opt-out", () => {
    const ledger = consentSourcesSubscriptions({
      apiUrl: "https://api.omni.dev",
      secret: "consent-secret",
    });
    for (const sub of ledger)
      expect(matchGlobPattern(sub.typePattern, "herald.contact.removed")).toBe(
        false,
      );
  });

  test("the seed writes a subscription's condition, updating or creating it", async () => {
    const written: Record<string, unknown>[] = [];
    const fakeDb = (existing: { id: string } | undefined) => ({
      query: {
        eventSubscriptionTable: { findFirst: async () => existing },
      },
      update: () => ({
        set: (values: Record<string, unknown>) => {
          written.push(values);
          return { where: async () => {} };
        },
      }),
      insert: () => ({
        values: async (values: Record<string, unknown>) => {
          written.push(values);
        },
      }),
    });
    const sub = mantleKeystoneFormSubscription({
      apiUrl: "https://api.mantle.omni.dev",
      secret: "keystone-secret",
    });

    await upsertSeededSubscription(
      fakeDb({ id: "sub-1" }),
      "org-platform",
      sub,
    );
    await upsertSeededSubscription(fakeDb(undefined), "org-platform", sub);

    expect(written).toHaveLength(2);
    for (const row of written) expect(row.condition).toBe(sub.condition);
  });

  test("the seed writes Mantle's Signet subscriptions the same way, without a condition", async () => {
    const written: Record<string, unknown>[] = [];
    const fakeDb = {
      query: {
        eventSubscriptionTable: { findFirst: async () => undefined },
      },
      insert: () => ({
        values: async (values: Record<string, unknown>) => {
          written.push(values);
        },
      }),
    };

    for (const sub of mantleSignetDocumentsSubscriptions({
      apiUrl: "https://api.mantle.omni.dev",
      secret: "signet-secret",
    }))
      await upsertSeededSubscription(fakeDb, "org-platform", sub);

    expect(written.map((row) => [row.name, row.condition])).toEqual([
      ["mantle-signet-signatures-completed", null],
      ["mantle-signet-documents-completed", null],
      ["mantle-signet-documents-voided", null],
    ]);
  });
});
