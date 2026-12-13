/**
 * Vortex must not re-assert organization-membership tuples from its replica.
 *
 * Gatekeeper owns the `organization` owner/admin/member tuples: it writes them on
 * every membership change and runs the authoritative reconciler from its own
 * `member` table. Vortex's `user_organization` is a partial, possibly stale
 * mirror (only users who have signed in to vortex, refreshed when they make a
 * request). A vortex reconciler writing tuples from that mirror re-granted
 * access Gatekeeper had revoked (a removed or demoted member, a suspended
 * workspace) every pass, and spread any corrupted row into every product that
 * checks Warden. Deleting from that mirror instead would revoke valid access for
 * every member vortex does not mirror. So vortex runs no membership reconciler
 */

import { describe, expect, it } from "bun:test";

describe("vortex organization-membership reconciler", () => {
  it("is not started at boot", async () => {
    const src = await Bun.file("src/server.ts").text();
    expect(src.includes("startWardenReconciler")).toBe(false);
  });

  it("no longer exists to re-assert tuples from the replica", async () => {
    expect(await Bun.file("src/lib/warden/reconciler.ts").exists()).toBe(false);
  });
});
