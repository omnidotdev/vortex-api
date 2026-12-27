/**
 * DLQ organization context tests.
 *
 * Verifies the fix for the 403 bug where DLQ routes failed for multi-org
 * users because validateSession picked an arbitrary first membership
 * instead of the organization specified via x-organization-id header.
 *
 * Membership comes from the userinfo answer's organizations claim, live from
 * Gatekeeper. Vortex's copy only decides without the claim (and then only its
 * recently confirmed rows, see membershipMirror.test.ts), so a workspace the
 * copy still lists after a removal never reached it grants nothing.
 *
 * validateSession's database is injected via its deps seam, and resolveAuth's
 * validators are injected, so no module mocking is needed. Only global fetch is
 * stubbed (for the Gatekeeper userinfo call) and restored afterwards.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import resolveAuth from "lib/auth/resolveAuth";
import validateSession from "lib/auth/session";
import { membershipRemovalTable } from "lib/db/schema";

import type { dbPool } from "lib/db/db";

// Fake user and org data
const TEST_USER_ID = randomUUID();
const TEST_IDP_ID = randomUUID();
const ORG_A = `org-a-${randomUUID()}`;
const ORG_B = `org-b-${randomUUID()}`;
const ORG_UNKNOWN = `org-unknown-${randomUUID()}`;

const ORG_REMOVED = `org-removed-${randomUUID()}`;

const OMNI_CLAIMS_ORGANIZATIONS =
  "https://manifold.omni.dev/@omni/claims/organizations";

const claim = (id: string) => ({ id, slug: id, type: "team", roles: [] });

// Userinfo answers per token: the user's two workspaces, one only, or none
// at all (a token issued without the organization scope)
const USERINFO: Record<string, object> = {
  "Bearer valid-token": {
    sub: TEST_IDP_ID,
    [OMNI_CLAIMS_ORGANIZATIONS]: [claim(ORG_A), claim(ORG_B)],
  },
  "Bearer org-a-only-token": {
    sub: TEST_IDP_ID,
    [OMNI_CLAIMS_ORGANIZATIONS]: [claim(ORG_A)],
  },
  "Bearer no-claims-token": { sub: TEST_IDP_ID },
};

/**
 * Fake db for validateSession. `copy` is what Vortex's copy holds for the
 * user, however it is read: a direct lookup, or the bounded read of fresh rows
 * (this fake cannot evaluate the bound, membershipMirror.test.ts covers it).
 * Write-backs from the claims are accepted and ignored
 */
const makeFakeDb = (copy: string[], targetOrgId?: string) =>
  ({
    query: {
      userTable: {
        findFirst: async () => ({
          id: TEST_USER_ID,
          identityProviderId: TEST_IDP_ID,
        }),
      },
      userOrganizationTable: {
        findFirst: async () => {
          const orgId = targetOrgId
            ? copy.find((id) => id === targetOrgId)
            : copy[0];
          return orgId
            ? { userId: TEST_USER_ID, organizationId: orgId }
            : undefined;
        },
      },
    },
    insert: () => ({
      values: () => ({ onConflictDoUpdate: async () => {} }),
    }),
    delete: () => ({ where: async () => {} }),
    select: () => ({
      from: (table: unknown) => ({
        // no membership removal is newer than the claims
        where: async () =>
          table === membershipRemovalTable
            ? []
            : copy.map((organizationId) => ({ organizationId })),
      }),
    }),
  }) as unknown as typeof dbPool;

/** validateSession bound to a fake database whose copy agrees with the claims */
const sessionWithFakeDb = (
  authHeader: string | undefined,
  targetOrgId?: string,
) =>
  validateSession(authHeader, targetOrgId, {
    db: makeFakeDb([ORG_A, ORG_B], targetOrgId),
  });

// Stub global fetch for the Gatekeeper userinfo call
const originalFetch = globalThis.fetch;

globalThis.fetch = (async (
  input: string | URL | Request,
  init?: RequestInit,
) => {
  const url = typeof input === "string" ? input : input.toString();
  const headers = (init?.headers as Record<string, string>) ?? {};

  if (url.includes("/oauth2/userinfo")) {
    const userinfo = USERINFO[headers.Authorization ?? ""];
    return userinfo
      ? new Response(JSON.stringify(userinfo), { status: 200 })
      : new Response("Unauthorized", { status: 401 });
  }

  return originalFetch(input, init);
}) as typeof fetch;

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("validateSession targetOrgId", () => {
  test("returns the targeted org when targetOrgId matches a membership", async () => {
    const result = await sessionWithFakeDb("Bearer valid-token", ORG_B);

    expect(result).not.toBeNull();
    expect(result!.organizationId).toBe(ORG_B);
    expect(result!.userId).toBe(TEST_USER_ID);
    expect(result!.idpUserId).toBe(TEST_IDP_ID);
  });

  test("returns null when targetOrgId does not match any membership", async () => {
    const result = await sessionWithFakeDb("Bearer valid-token", ORG_UNKNOWN);

    expect(result).toBeNull();
  });

  test("falls back to first membership when targetOrgId is omitted", async () => {
    const result = await sessionWithFakeDb("Bearer valid-token");

    expect(result).not.toBeNull();
    expect(result!.organizationId).toBe(ORG_A);
    expect(result!.userId).toBe(TEST_USER_ID);
  });
});

describe("validateSession membership source", () => {
  test("the claim decides, even when the copy still lists a workspace the user left", async () => {
    // the removal never reached Vortex, so its copy still has ORG_REMOVED
    const db = makeFakeDb([ORG_REMOVED, ORG_A], ORG_REMOVED);

    expect(
      await validateSession("Bearer org-a-only-token", ORG_REMOVED, { db }),
    ).toBeNull();
  });

  test("the first workspace comes from the claim, not the copy", async () => {
    const db = makeFakeDb([ORG_REMOVED, ORG_A]);

    const result = await validateSession("Bearer org-a-only-token", undefined, {
      db,
    });

    expect(result?.organizationId).toBe(ORG_A);
  });

  test("without the claim, the copy's fresh rows decide", async () => {
    const db = makeFakeDb([ORG_B], ORG_B);

    const result = await validateSession("Bearer no-claims-token", ORG_B, {
      db,
    });

    expect(result?.organizationId).toBe(ORG_B);
  });

  test("without the claim and no fresh copied rows, there is no session", async () => {
    const db = makeFakeDb([]);

    expect(
      await validateSession("Bearer no-claims-token", undefined, { db }),
    ).toBeNull();
  });
});

describe("resolveAuth targetOrgId passthrough", () => {
  // API key validation is forced to miss so the session path is exercised
  const deps = {
    validateApiKey: async () => null,
    validateSession: sessionWithFakeDb,
  };

  test("passes targetOrgId through to validateSession for session auth", async () => {
    const result = await resolveAuth("Bearer valid-token", ORG_B, deps);

    expect(result).not.toBeNull();
    expect(result!.organizationId).toBe(ORG_B);
  });

  test("works without targetOrgId (backwards compatible)", async () => {
    const result = await resolveAuth("Bearer valid-token", undefined, deps);

    expect(result).not.toBeNull();
    expect(result!.organizationId).toBe(ORG_A);
  });

  test("forwards the targetOrgId argument it receives", async () => {
    let capturedTargetOrgId: string | undefined;

    const traced = {
      validateApiKey: async () => null,
      validateSession: async (
        _authHeader: string | undefined,
        targetOrgId?: string,
      ) => {
        capturedTargetOrgId = targetOrgId;
        return {
          organizationId: targetOrgId ?? ORG_A,
          userId: TEST_USER_ID,
          idpUserId: TEST_IDP_ID,
        };
      },
    };

    await resolveAuth("Bearer valid-token", ORG_B, traced);
    expect(capturedTargetOrgId).toBe(ORG_B);

    await resolveAuth("Bearer valid-token", undefined, traced);
    expect(capturedTargetOrgId).toBeUndefined();
  });
});

describe("DLQ route x-organization-id header", () => {
  test("DLQ route source reads x-organization-id and passes to resolveAuth", async () => {
    // Structural assertion: every resolveAuth call in dlq.ts forwards the
    // x-organization-id header as the targetOrgId argument
    const dlqSource = await Bun.file(
      `${import.meta.dir}/../../routes/dlq.ts`,
    ).text();

    const resolveAuthCalls = dlqSource.match(/resolveAuth\([^)]+\)/g) ?? [];

    expect(resolveAuthCalls.length).toBeGreaterThan(0);

    for (const call of resolveAuthCalls) {
      expect(call).toContain('headers["x-organization-id"]');
    }
  });
});
