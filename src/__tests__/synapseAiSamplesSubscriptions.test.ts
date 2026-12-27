import { describe, expect, test } from "bun:test";

import {
  ERASURE_RETRY_POLICY,
  synapseAiSamplesSubscriptions,
  upsertSeededSubscription,
} from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";

const gatewayUrl = "https://gateway.synapse.omni.dev/";

describe("Synapse AI sample erasure subscriptions", () => {
  test("deliver consent changes and account deletions to the gateway", () => {
    const [consent, deleted] = synapseAiSamplesSubscriptions({
      gatewayUrl,
      secret: "samples-secret",
    });

    expect(consent).toMatchObject({
      name: "synapse-ai-samples-consent",
      sourcePattern: "omni.platform",
      typePattern: "platform.consent.changed",
      targetUrl: "https://gateway.synapse.omni.dev/webhooks/ai-samples",
      hmacSecret: "samples-secret",
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    });
    expect(deleted).toMatchObject({
      name: "synapse-ai-samples-user-deleted",
      sourcePattern: "omni.gatekeeper",
      typePattern: "gatekeeper.user.deleted",
      targetUrl: "https://gateway.synapse.omni.dev/webhooks/ai-samples",
      hmacSecret: "samples-secret",
      payloadMode: "envelope",
    });
  });

  test("match the emitted event types and nothing broader", () => {
    const [consent, deleted] = synapseAiSamplesSubscriptions({
      gatewayUrl,
      secret: "s",
    });

    expect(
      matchGlobPattern(consent?.typePattern ?? "", "platform.consent.changed"),
    ).toBe(true);
    expect(
      matchGlobPattern(deleted?.typePattern ?? "", "gatekeeper.user.deleted"),
    ).toBe(true);
    expect(
      matchGlobPattern(deleted?.typePattern ?? "", "gatekeeper.user.created"),
    ).toBe(false);
  });

  test("retry a withdrawal for hours, so a gateway restart does not lose an erasure", () => {
    const [consent, deleted] = synapseAiSamplesSubscriptions({
      gatewayUrl,
      secret: "s",
    });

    // vortex-worker allows at most 10 attempts, so 9 retries is the most a
    // subscription can get
    expect(ERASURE_RETRY_POLICY.maxRetries).toBe(9);
    expect(ERASURE_RETRY_POLICY.initialBackoffMs).toBeGreaterThanOrEqual(
      60_000,
    );
    expect(consent).toMatchObject(ERASURE_RETRY_POLICY);
    // the boot seed gives every deletion subscription DELETION_RETRY_POLICY
    expect(deleted).not.toHaveProperty("maxRetries");
  });

  test("the seed writes the retry policy when updating or creating", async () => {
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
    const [consent] = synapseAiSamplesSubscriptions({
      gatewayUrl,
      secret: "s",
    });
    if (!consent) throw new Error("expected the consent subscription");

    await upsertSeededSubscription(
      fakeDb({ id: "sub-1" }),
      "org-platform",
      consent,
    );
    await upsertSeededSubscription(fakeDb(undefined), "org-platform", consent);

    expect(written).toHaveLength(2);
    for (const row of written) expect(row).toMatchObject(ERASURE_RETRY_POLICY);
  });
});
