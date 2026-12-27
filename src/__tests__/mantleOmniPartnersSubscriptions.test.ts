import { describe, expect, test } from "bun:test";

import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";

import { seedEventSchemas } from "lib/db/seeds/eventSchema.seed";
import {
  mantleOmniPartnersSubscriptions,
  upsertSeededSubscription,
} from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";

/**
 * Omni's partner program runs in Mantle on Gatekeeper referrals and Aether
 * invoice outcomes, delivered to one signed endpoint
 */
describe("Mantle Omni partners subscriptions", () => {
  const subs = mantleOmniPartnersSubscriptions({
    apiUrl: "https://api.mantle.omni.dev/",
    secret: "omni-partners-secret",
  });

  test("deliver referrals and paid, refunded and disputed invoices, signed, as the untransformed envelope", () => {
    const shared = {
      targetUrl: "https://api.mantle.omni.dev/webhooks/omni-partners",
      hmacSecret: "omni-partners-secret",
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    };

    expect(subs).toHaveLength(4);
    expect(subs[0]).toMatchObject({
      ...shared,
      name: "mantle-omni-partners-referrals",
      sourcePattern: "omni.gatekeeper",
      typePattern: "gatekeeper.user.referred",
    });
    expect(subs[1]).toMatchObject({
      ...shared,
      name: "mantle-omni-partners-invoices-paid",
      sourcePattern: "omni.aether",
      typePattern: "aether.invoice.paid",
    });
    expect(subs[2]).toMatchObject({
      ...shared,
      name: "mantle-omni-partners-invoices-refunded",
      sourcePattern: "omni.aether",
      typePattern: "aether.invoice.refunded",
    });
    expect(subs[3]).toMatchObject({
      ...shared,
      name: "mantle-omni-partners-invoices-disputed",
      sourcePattern: "omni.aether",
      typePattern: "aether.invoice.disputed",
    });
  });

  test("match only referrals and paid, refunded and disputed invoices", () => {
    const matches = (type: string) =>
      subs.some((sub) => matchGlobPattern(sub.typePattern, type));

    expect(matches("gatekeeper.user.referred")).toBe(true);
    expect(matches("aether.invoice.paid")).toBe(true);
    expect(matches("aether.invoice.refunded")).toBe(true);
    expect(matches("aether.invoice.disputed")).toBe(true);
    expect(matches("gatekeeper.user.created")).toBe(false);
    expect(matches("aether.subscription.changed")).toBe(false);
  });

  test("the seed writes them without a condition", async () => {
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

    for (const sub of subs)
      await upsertSeededSubscription(fakeDb, "org-platform", sub);

    expect(written.map((row) => [row.name, row.condition])).toEqual([
      ["mantle-omni-partners-referrals", null],
      ["mantle-omni-partners-invoices-paid", null],
      ["mantle-omni-partners-invoices-refunded", null],
      ["mantle-omni-partners-invoices-disputed", null],
    ]);
  });
});

describe("gatekeeper.user.referred schema", () => {
  test("accepts exactly what Gatekeeper sends, old payload included", async () => {
    let rows: { name: string; payloadSchema: Record<string, unknown> }[] = [];
    await seedEventSchemas(
      {
        insert: () => ({
          values: (values: typeof rows) => {
            rows = values;
            return { onConflictDoUpdate: async () => undefined };
          },
        }),
      },
      "platform-org",
    );
    const schema = rows.find(
      (row) => row.name === "gatekeeper.user.referred",
    )?.payloadSchema;
    expect(schema).toBeDefined();
    if (!schema) return;

    const validate = addFormats(new Ajv2020({ allErrors: true })).compile(
      schema,
    );
    const event = {
      userId: "user-1",
      code: "partner-code",
      emailSha256: "a".repeat(64),
      referredAt: "2026-12-21T12:00:00.000Z",
    };

    // An event staged before Gatekeeper sent recent codes and the canonical
    // hash still validates
    expect(validate(event)).toBe(true);
    const current = {
      ...event,
      codes: ["partner-code", "site-tag"],
      emailCanonicalSha256: "b".repeat(64),
    };
    expect(validate(current)).toBe(true);
    expect(validate({ ...current, codes: [] })).toBe(false);
    expect(validate({ ...current, codes: ["a", "b", "c", "d"] })).toBe(false);
    expect(validate({ ...current, codes: "partner-code" })).toBe(false);
    // The address itself never travels with a referral
    expect(validate({ ...event, email: "someone@example.com" })).toBe(false);
    const { code: _code, ...withoutCode } = event;
    expect(validate(withoutCode)).toBe(false);
  });
});
