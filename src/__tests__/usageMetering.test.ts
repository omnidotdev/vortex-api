/**
 * Durable execution metering and entitlement resolution tests.
 *
 * Covers:
 *  - entitlement values never failing open to unlimited (missing account,
 *    Aether outage, unparseable values)
 *  - the monthly execution allowance being admitted and counted through the
 *    durable usage counter (so deleting workflows or runs cannot reset it)
 *  - function resource limits being clamped to plan maximums
 *  - every run-starting path reserving from the allowance before inserting
 */

import { describe, expect, test } from "bun:test";

import { getTableConfig } from "drizzle-orm/pg-core";

import { usageCounterTable } from "lib/db/schema";
import {
  checkExecutionCapacity,
  getOrganizationTier,
  getPlanLimit,
  reserveExecutions,
} from "lib/entitlements/enforce";
import { clampFunctionLimits } from "lib/entitlements/functionLimits";
import {
  UNLIMITED,
  createEntitlementsResolver,
  parseLimitValue,
} from "lib/entitlements/resolve";
import {
  EXECUTIONS_METER,
  currentPeriodStart,
} from "lib/entitlements/usageCounter";

import type { EntitlementsResponse } from "@omnidotdev/providers/billing";
import type { UsageStore } from "lib/entitlements/usageCounter";

// Values are typed as strings by the shared billing type, but Aether sends raw
// JSON, so tests feed both shapes
const entitlements = (
  values: Record<string, string | number | boolean>,
): EntitlementsResponse => ({
  billingAccountId: "ba-1",
  entityType: "organization",
  entityId: "org-1",
  entitlementVersion: 1,
  entitlements: Object.entries(values).map(([featureKey, value]) => ({
    id: featureKey,
    productId: "vortex",
    featureKey,
    value: value as string,
    source: "plan",
    validFrom: "2026-01-01T00:00:00Z",
    validUntil: null,
  })),
});

/** Billing enabled, with a fixed entitlements response */
const withPlan = (plan: EntitlementsResponse | null) => ({
  hasBilling: true,
  resolveEntitlements: async () => plan,
});

/** In-memory store with the same guarded-upsert semantics as Postgres */
const memoryStore = () => {
  const counts = new Map<string, number>();
  const key = (org: string, meter: string, period: string) =>
    `${org}:${meter}:${period}`;
  const store: UsageStore = {
    current: async (org, meter, period) =>
      counts.get(key(org, meter, period)) ?? 0,
    reserve: async (org, meter, period, units, limit) => {
      const k = key(org, meter, period);
      const current = counts.get(k) ?? 0;
      if (limit !== UNLIMITED && current + units > limit) return false;
      counts.set(k, current + units);
      return true;
    },
  };
  return { store, counts };
};

describe("parseLimitValue", () => {
  test("parses explicit limits and the unlimited sentinels", () => {
    expect(parseLimitValue("2500")).toBe(2500);
    expect(parseLimitValue("0")).toBe(0);
    expect(parseLimitValue("-1")).toBe(UNLIMITED);
    expect(parseLimitValue("unlimited")).toBe(UNLIMITED);
    expect(parseLimitValue("true")).toBe(1);
    expect(parseLimitValue("false")).toBe(0);
  });

  test("parses the raw JSON values Aether actually sends", () => {
    expect(parseLimitValue(250000)).toBe(250000);
    expect(parseLimitValue(0)).toBe(0);
    expect(parseLimitValue(-1)).toBe(UNLIMITED);
    expect(parseLimitValue(12.9)).toBe(12);
    expect(parseLimitValue(true)).toBe(1);
    expect(parseLimitValue(false)).toBe(0);
    expect(parseLimitValue(" 2500 ")).toBe(2500);
  });

  test("returns null for a numeric or structured value it cannot trust", () => {
    expect(parseLimitValue(-7)).toBeNull();
    expect(parseLimitValue(Number.NaN)).toBeNull();
    expect(parseLimitValue(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseLimitValue({ limit: 5 })).toBeNull();
    expect(parseLimitValue([1])).toBeNull();
  });

  test("returns null (fall back to the tier default) for garbage", () => {
    expect(parseLimitValue("lots")).toBeNull();
    expect(parseLimitValue("NaN")).toBeNull();
    expect(parseLimitValue("")).toBeNull();
    expect(parseLimitValue("-7")).toBeNull();
    expect(parseLimitValue(null)).toBeNull();
  });
});

describe("getPlanLimit never fails open", () => {
  test("reads the numeric limits Aether sends on the wire", async () => {
    const plan = entitlements({
      tier: "team",
      max_event_schemas: -1,
      max_workflows: 25,
      max_executions_per_month: 250000,
    });
    expect(
      await getPlanLimit("org-1", "max_event_schemas", withPlan(plan)),
    ).toBe(UNLIMITED);
    expect(await getPlanLimit("org-1", "max_workflows", withPlan(plan))).toBe(
      25,
    );
    expect(
      await getPlanLimit("org-1", "max_executions_per_month", withPlan(plan)),
    ).toBe(250000);
  });

  test("no billing account resolves to the free tier", async () => {
    expect(
      await getPlanLimit("org-1", "max_executions_per_month", withPlan(null)),
    ).toBe(2500);
    expect(await getPlanLimit("org-1", "max_workflows", withPlan(null))).toBe(
      5,
    );
  });

  test("an unparseable value resolves to the tier default, not unlimited", async () => {
    const plan = entitlements({
      tier: "free",
      max_executions_per_month: "garbage",
    });

    expect(
      await getPlanLimit("org-1", "max_executions_per_month", withPlan(plan)),
    ).toBe(2500);
  });

  test("a key missing from a paid plan resolves to that tier's catalog value", async () => {
    const plan = entitlements({ tier: "pro" });

    expect(
      await getPlanLimit("org-1", "max_executions_per_month", withPlan(plan)),
    ).toBe(50_000);
    expect(await getPlanLimit("org-1", "max_workflows", withPlan(plan))).toBe(
      UNLIMITED,
    );
  });

  test("an explicit plan value wins", async () => {
    const plan = entitlements({ tier: "pro", max_executions_per_month: "-1" });

    expect(
      await getPlanLimit("org-1", "max_executions_per_month", withPlan(plan)),
    ).toBe(UNLIMITED);
  });

  test("an unknown feature key is closed rather than unlimited", async () => {
    expect(await getPlanLimit("org-1", "max_unknown", withPlan(null))).toBe(0);
  });

  test("an unknown tier value is treated as free", async () => {
    expect(
      await getOrganizationTier(
        "org-1",
        withPlan(entitlements({ tier: "platinum" })),
      ),
    ).toBe("free");
  });
});

describe("createEntitlementsResolver", () => {
  test("not_found is the free tier", async () => {
    const resolver = createEntitlementsResolver({
      billing: { getEntitlementsResult: async () => ({ status: "not_found" }) },
      appId: "vortex",
    });

    expect(await resolver.resolve("org-1")).toBeNull();
  });

  test("an outage keeps the last known plan, else the free tier", async () => {
    let up = true;
    const plan = entitlements({ tier: "team" });
    const resolver = createEntitlementsResolver({
      billing: {
        getEntitlementsResult: async () =>
          up
            ? { status: "success", data: plan }
            : { status: "unavailable", error: "down" },
      },
      appId: "vortex",
    });

    expect(await resolver.resolve("org-1")).toBe(plan);
    up = false;
    expect(await resolver.resolve("org-1")).toBe(plan);
    expect(await resolver.resolve("org-2")).toBeNull();

    // A plan change forgets the remembered plan
    resolver.forget("org-1");
    expect(await resolver.resolve("org-1")).toBeNull();
  });

  test("a thrown billing call counts as unavailable", async () => {
    const resolver = createEntitlementsResolver({
      billing: {
        getEntitlementsResult: async () => {
          throw new Error("boom");
        },
      },
      appId: "vortex",
    });

    expect(await resolver.resolve("org-1")).toBeNull();
  });
});

describe("reserveExecutions", () => {
  const NOW = new Date("2026-11-15T12:00:00Z");

  const deps = (limit: number, store: UsageStore) => ({
    hasBilling: true,
    store,
    getPlanLimit: async () => limit,
    now: NOW,
  });

  test("counts admitted executions in the current month's counter", async () => {
    const { store, counts } = memoryStore();

    expect(await reserveExecutions("org-1", 1, deps(3, store))).toBe(true);
    expect(await reserveExecutions("org-1", 2, deps(3, store))).toBe(true);
    expect(counts.get(`org-1:${EXECUTIONS_METER}:2026-11-01`)).toBe(3);
  });

  test("refuses once the allowance is spent, without consuming", async () => {
    const { store, counts } = memoryStore();

    expect(await reserveExecutions("org-1", 2, deps(2, store))).toBe(true);
    expect(await reserveExecutions("org-1", 1, deps(2, store))).toBe(false);
    expect(counts.get(`org-1:${EXECUTIONS_METER}:2026-11-01`)).toBe(2);
    expect(await checkExecutionCapacity("org-1", 1, deps(2, store))).toBe(
      false,
    );
  });

  test("usage is not derived from run rows, so deletions cannot reset it", async () => {
    // The counter has no foreign key to workflows or runs (nothing cascades
    // into it), and the allowance never counts workflow_run rows
    expect(getTableConfig(usageCounterTable).foreignKeys).toHaveLength(0);

    const enforce = await Bun.file("src/lib/entitlements/enforce.ts").text();
    expect(enforce).not.toContain("workflowRunTable");
  });

  test("a new month starts a fresh allowance", async () => {
    const { store } = memoryStore();
    await reserveExecutions("org-1", 2, deps(2, store));

    expect(
      await reserveExecutions("org-1", 1, {
        ...deps(2, store),
        now: new Date("2026-12-01T00:00:00Z"),
      }),
    ).toBe(true);
  });

  test("is uncapped when self-hosted", async () => {
    const { store, counts } = memoryStore();

    expect(
      await reserveExecutions("org-1", 10_000, {
        ...deps(1, store),
        hasBilling: false,
      }),
    ).toBe(true);
    expect(counts.size).toBe(0);
  });

  test("period keys are UTC calendar months", () => {
    expect(currentPeriodStart(new Date("2026-03-31T23:59:59Z"))).toBe(
      "2026-03-01",
    );
  });
});

describe("clampFunctionLimits", () => {
  const free = async (_org: string, key: string) =>
    ({
      max_function_memory_mb: 128,
      max_function_timeout_ms: 30_000,
      max_function_output_bytes: 1_048_576,
    })[key] ?? 0;

  test("caps every requested field at the plan maximum", async () => {
    expect(
      await clampFunctionLimits(
        "org-1",
        { memoryMb: 65_536, timeoutMs: 86_400_000, maxOutputBytes: 1e12 },
        free,
      ),
    ).toEqual({
      memoryMb: 128,
      timeoutMs: 30_000,
      maxOutputBytes: 1_048_576,
    });
  });

  test("keeps requests within the plan as-is and omits unset fields", async () => {
    expect(await clampFunctionLimits("org-1", { memoryMb: 64 }, free)).toEqual({
      memoryMb: 64,
    });
    expect(await clampFunctionLimits("org-1", null, free)).toBeNull();
  });

  test("drops non-numeric or non-positive stored values", async () => {
    expect(
      await clampFunctionLimits(
        "org-1",
        { memoryMb: "9999", timeoutMs: -5, maxOutputBytes: Number.NaN },
        free,
      ),
    ).toBeNull();
  });

  test("passes values through when the plan is unlimited", async () => {
    expect(
      await clampFunctionLimits(
        "org-1",
        { memoryMb: 4096 },
        async () => UNLIMITED,
      ),
    ).toEqual({ memoryMb: 4096 });
  });
});

describe("every run start reserves from the allowance first", () => {
  const files = [
    "src/api.ts",
    "src/webhooks.ts",
    "src/routes/runs.ts",
    "src/lib/triggers/cron.ts",
    "src/lib/triggers/polling.ts",
  ];

  for (const file of files) {
    test(`${file} reserves before each run insert`, async () => {
      const source = await Bun.file(file).text();
      const segments = source.split(".insert(workflowRunTable)");

      // Every insert is preceded (since the previous insert) by a reservation
      for (const segment of segments.slice(0, -1)) {
        expect(segment).toContain("reserveExecutions(");
      }
    });
  }

  test("the S3 webhook reserves one execution per record", async () => {
    const source = await Bun.file("src/webhooks.ts").text();

    expect(source).toMatch(
      /reserveExecutions\(\s*workflow\.organizationId,\s*payload\.Records\.length,?\s*\)/,
    );
  });
});
