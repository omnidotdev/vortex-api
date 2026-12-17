import { describe, expect, test } from "bun:test";

import {
  blinkHeimdallSubscription,
  upsertSeededSubscription,
} from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";
import {
  isValidCondition,
  matchesCondition,
} from "lib/subscriptions/condition";

const apiUrl = "https://api.blink.omni.dev";

const resolution = (product: string, action = "take_down") => ({
  type: "heimdall.report.resolved",
  source: "omni.heimdall",
  data: {
    reportId: "report-1",
    product,
    targetType: "profile",
    targetId: "profile-1",
    targetUrl: "https://blink.omni.dev/someone",
    action,
  },
});

describe("Blink Heimdall report subscription", () => {
  test("delivers report resolutions to /webhooks/heimdall, signed, as the untransformed envelope", () => {
    const sub = blinkHeimdallSubscription({
      apiUrl: `${apiUrl}/`,
      secret: "heimdall-secret",
    });

    expect(sub).toMatchObject({
      name: "blink-heimdall-reports",
      sourcePattern: "omni.heimdall",
      typePattern: "heimdall.report.resolved",
      targetUrl: `${apiUrl}/webhooks/heimdall`,
      hmacSecret: "heimdall-secret",
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    });
  });

  test("matches report resolutions and nothing broader", () => {
    const { typePattern } = blinkHeimdallSubscription({ apiUrl, secret: "s" });

    expect(matchGlobPattern(typePattern, "heimdall.report.resolved")).toBe(
      true,
    );
    expect(matchGlobPattern(typePattern, "heimdall.case.resolved")).toBe(false);
  });

  test("delivers only Blink's reports", () => {
    const { condition } = blinkHeimdallSubscription({ apiUrl, secret: "s" });

    expect(isValidCondition(condition)).toBe(true);
    for (const action of ["take_down", "restore", "dismiss"])
      expect(matchesCondition(condition, resolution("blink", action))).toBe(
        true,
      );
    expect(matchesCondition(condition, resolution("crystal"))).toBe(false);
    expect(
      matchesCondition(condition, {
        type: "heimdall.report.resolved",
        data: {},
      }),
    ).toBe(false);
  });

  test("the seed writes its condition, updating or creating it", async () => {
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
    const sub = blinkHeimdallSubscription({ apiUrl, secret: "s" });

    await upsertSeededSubscription(
      fakeDb({ id: "sub-1" }),
      "org-platform",
      sub,
    );
    await upsertSeededSubscription(fakeDb(undefined), "org-platform", sub);

    expect(written).toHaveLength(2);
    for (const row of written)
      expect(row.condition).toBe('event.data.product == "blink"');
  });
});
