import { describe, expect, test } from "bun:test";

import {
  RETIRED_SUBSCRIPTIONS,
  synapseAiSamplesSubscriptions,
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

  test("Facet's own consent delivery is retired", () => {
    expect(RETIRED_SUBSCRIPTIONS).toContain("facet-platform-consent");
    const names = synapseAiSamplesSubscriptions({
      gatewayUrl,
      secret: "s",
    }).map((sub) => sub.name);
    for (const name of RETIRED_SUBSCRIPTIONS) {
      expect(names).not.toContain(name);
    }
  });
});
