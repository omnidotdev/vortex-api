import { describe, expect, test } from "bun:test";

import { eventSubscriptionTable } from "lib/db/schema";
import seedEventSubscriptions, {
  RETIRED_SUBSCRIPTIONS,
  aetherSubscriptions,
  arborSubscriptions,
  fractalSubscriptions,
  keystoneSubscriptions,
  runaSubscriptions,
  synapseAiSamplesSubscriptions,
  vortexSubscriptions,
} from "lib/db/seeds/eventSubscriptions.seed";

describe("retired event subscriptions", () => {
  test("the legacy aether-idp user.* subscription is retired", () => {
    expect(RETIRED_SUBSCRIPTIONS).toContain("aether-idp");
  });

  test("Facet's own consent delivery is retired, since Facet keeps no AI samples", () => {
    expect(RETIRED_SUBSCRIPTIONS).toContain("facet-platform-consent");
  });

  test("a retired name is never one the seed still creates", () => {
    const seeded = [
      ...aetherSubscriptions({ apiUrl: "https://a", secret: "s" }),
      ...keystoneSubscriptions({ apiUrl: "https://k", secret: "s" }),
      ...fractalSubscriptions({ apiUrl: "https://f", secret: "s" }),
      ...arborSubscriptions({ apiUrl: "https://ar", secret: "s" }),
      ...runaSubscriptions({ apiUrl: "https://r", secret: "s" }),
      ...vortexSubscriptions({ apiUrl: "https://v", secret: "s" }),
      ...synapseAiSamplesSubscriptions({
        gatewayUrl: "https://g",
        secret: "s",
      }),
    ].map((sub) => sub.name);

    for (const name of RETIRED_SUBSCRIPTIONS) {
      expect(seeded).not.toContain(name);
    }
  });

  test("boot seeding deletes retired subscriptions", async () => {
    const deletedFrom: unknown[] = [];
    const db = {
      query: {
        eventSubscriptionTable: { findFirst: async () => ({ id: "x" }) },
      },
      select: () => ({ from: () => ({ where: async () => [] }) }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
      insert: () => ({ values: async () => undefined }),
      delete: (table: unknown) => {
        deletedFrom.push(table);
        return {
          where: () => ({ returning: async () => [{ name: "aether-idp" }] }),
        };
      },
    };

    await seedEventSubscriptions(db, "platform-org");

    expect(deletedFrom).toEqual([eventSubscriptionTable]);
  });
});
