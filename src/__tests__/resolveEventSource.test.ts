import { describe, expect, test } from "bun:test";

import {
  PLATFORM_EVENT_SOURCE,
  resolveEventSource,
} from "lib/auth/resolveAuth";

const PLATFORM_ORG = "platform-org";
const TENANT_ORG = "tenant-org";

describe("resolveEventSource (event source pinning)", () => {
  test("the internal service principal may emit the reserved platform source", () => {
    expect(
      resolveEventSource(
        { name: "Service Key", isServiceKey: true },
        PLATFORM_EVENT_SOURCE,
      ),
    ).toBe(PLATFORM_EVENT_SOURCE);
  });

  test("a tenant/product key forging the platform source is rejected (null)", () => {
    expect(
      resolveEventSource(
        { name: "runa-prod-key", isServiceKey: false },
        PLATFORM_EVENT_SOURCE,
      ),
    ).toBeNull();
    // isServiceKey unset defaults to a non-service (tenant) principal
    expect(
      resolveEventSource({ name: "runa-prod-key" }, PLATFORM_EVENT_SOURCE),
    ).toBeNull();
  });

  test("a platform-org product key may set its own product source", () => {
    expect(
      resolveEventSource(
        { name: "runa-prod-key", organizationId: PLATFORM_ORG },
        "omni.runa",
        PLATFORM_ORG,
      ),
    ).toBe("omni.runa");
  });

  test("a tenant key may not claim a first-party product source", () => {
    for (const source of ["omni.aether", "omni.gatekeeper", "OMNI.Aether "]) {
      expect(
        resolveEventSource(
          { name: "tenant-key", organizationId: TENANT_ORG },
          source,
          PLATFORM_ORG,
        ),
      ).toBeNull();
    }
  });

  test("a tenant key named like a first-party source cannot claim it by default", () => {
    expect(
      resolveEventSource(
        { name: "omni.aether", organizationId: TENANT_ORG },
        undefined,
        PLATFORM_ORG,
      ),
    ).toBeNull();
  });

  test("first-party sources are refused when the platform org is not configured", () => {
    expect(
      resolveEventSource(
        { name: "k", organizationId: TENANT_ORG },
        "omni.aether",
        undefined,
      ),
    ).toBeNull();
  });

  test("a platform-org key (not the service key) may not claim omni.platform", () => {
    expect(
      resolveEventSource(
        { name: "k", organizationId: PLATFORM_ORG },
        PLATFORM_EVENT_SOURCE,
        PLATFORM_ORG,
      ),
    ).toBeNull();
  });

  test("a tenant key may use any source outside the reserved namespace", () => {
    expect(
      resolveEventSource(
        { name: "k", organizationId: TENANT_ORG },
        "acme.orders",
        PLATFORM_ORG,
      ),
    ).toBe("acme.orders");
  });

  test("a service key may set an arbitrary (non-platform) source", () => {
    expect(
      resolveEventSource(
        { name: "Service Key", isServiceKey: true },
        "omni.fractal",
      ),
    ).toBe("omni.fractal");
  });

  test("defaults to the credential name when no source is supplied", () => {
    expect(resolveEventSource({ name: "runa-prod-key" }, undefined)).toBe(
      "runa-prod-key",
    );
    expect(resolveEventSource({ name: "runa-prod-key" }, "")).toBe(
      "runa-prod-key",
    );
  });

  test("falls back to 'unknown' when neither source nor name is present", () => {
    expect(resolveEventSource({}, undefined)).toBe("unknown");
  });
});
