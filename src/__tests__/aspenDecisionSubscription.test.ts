import { describe, expect, test } from "bun:test";

import { aspenDecisionSubscription } from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";
import {
  isValidCondition,
  matchesCondition,
} from "lib/subscriptions/condition";

const apiUrl = "https://api.aspen.omni.dev";

const decision = (product: string) => ({
  type: "bifrost.application.decided",
  source: "omni.bifrost",
  data: {
    product,
    sourceApplicationId: "application-1",
    userId: "user-1",
    decision: "approved",
  },
});

describe("Aspen closed-beta decision subscription", () => {
  test("delivers decisions to /webhooks/vortex, signed, as the untransformed envelope", () => {
    expect(
      aspenDecisionSubscription({ apiUrl: `${apiUrl}/`, secret: "s" }),
    ).toMatchObject({
      name: "aspen-application-decisions",
      sourcePattern: "omni.bifrost",
      targetUrl: `${apiUrl}/webhooks/vortex`,
      hmacSecret: "s",
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    });
  });

  test("delivers only decisions about Aspen's applicants", () => {
    const { condition, typePattern } = aspenDecisionSubscription({
      apiUrl,
      secret: "s",
    });

    expect(matchGlobPattern(typePattern, decision("aspen").type)).toBe(true);
    expect(matchGlobPattern(typePattern, "bifrost.application.created")).toBe(
      false,
    );
    expect(isValidCondition(condition)).toBe(true);
    expect(matchesCondition(condition, decision("aspen"))).toBe(true);
    expect(matchesCondition(condition, decision("crystal"))).toBe(false);
  });
});
