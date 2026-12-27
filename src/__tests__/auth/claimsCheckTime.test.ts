/**
 * Vortex's copy of a user's memberships is stamped with when Gatekeeper was
 * asked for the claims it writes back, not when it writes them. Membership
 * events are ordered against that stamp (a removal older than the copy is
 * taken as superseded), so claims answered before a removal but written back
 * after it, from the claims cache or a slow userinfo answer, must not look
 * newer than the removal and keep the membership alive.
 *
 * Both request paths are driven with a stubbed userinfo endpoint and a
 * recording database: REST (`validateSession`, which asks on every request)
 * and GraphQL (`resolveUser`, which caches a token's claims for 30 seconds)
 */

import { afterAll, describe, expect, setSystemTime, test } from "bun:test";

import validateSession from "lib/auth/session";
import { userOrganizationTable } from "lib/db/schema";
import { resolveUser } from "lib/graphql/plugins/authentication.plugin";

import type { dbPool } from "lib/db/db";

const OMNI_CLAIMS_ORGANIZATIONS =
  "https://manifold.omni.dev/@omni/claims/organizations";

const ASKED_AT = Date.parse("2026-12-15T10:00:00.000Z");

/** The clock the stubbed userinfo endpoint advances while it answers */
let clock = ASKED_AT;
let userinfoCalls = 0;

const originalFetch = globalThis.fetch;

globalThis.fetch = (async (
  input: string | URL | Request,
  init?: RequestInit,
) => {
  const url = typeof input === "string" ? input : input.toString();
  if (!url.includes("/oauth2/userinfo")) return originalFetch(input, init);

  userinfoCalls++;
  // a slow answer: Gatekeeper read the memberships when it was asked
  clock += 5_000;
  setSystemTime(new Date(clock));

  return new Response(
    JSON.stringify({
      sub: "idp-alice",
      email: "alice@test.local",
      [OMNI_CLAIMS_ORGANIZATIONS]: [
        { id: "org-a", slug: "a", type: "team", roles: ["member"] },
      ],
    }),
    { status: 200 },
  );
}) as typeof fetch;

afterAll(() => {
  globalThis.fetch = originalFetch;
  setSystemTime();
});

/** Recording database: the membership write-backs, by the stamp they carry */
const recordingDb = () => {
  const stamps: unknown[] = [];

  const db = {
    query: {
      userTable: {
        findFirst: async () => ({
          id: "local-alice",
          identityProviderId: "idp-alice",
        }),
      },
    },
    insert: (table: unknown) => ({
      values: (values: { syncedAt?: string }) => ({
        onConflictDoUpdate: () => {
          if (table === userOrganizationTable) stamps.push(values.syncedAt);
          return Object.assign(Promise.resolve(), {
            returning: async () => [
              { id: "local-alice", identityProviderId: "idp-alice" },
            ],
          });
        },
      }),
    }),
    update: () => ({
      set: () => ({
        where: () => ({
          returning: async () => [
            { id: "local-alice", identityProviderId: "idp-alice" },
          ],
        }),
      }),
    }),
    delete: () => ({ where: async () => {} }),
    // no removal is newer than the claims
    select: () => ({ from: () => ({ where: async () => [] }) }),
  };

  return { db, stamps };
};

const askedAt = (ms: number) => new Date(ms).toISOString();

describe("REST: validateSession", () => {
  test("stamps the copy with when userinfo was asked, not when it answered", async () => {
    clock = ASKED_AT;
    setSystemTime(new Date(clock));
    const { db, stamps } = recordingDb();

    await validateSession("Bearer rest-token", undefined, {
      db: db as unknown as typeof dbPool,
      now: () => clock,
    });

    expect(stamps).toEqual([askedAt(ASKED_AT)]);
  });
});

describe("GraphQL: resolveUser", () => {
  test("a token's cached claims keep the time they were asked for", async () => {
    clock = ASKED_AT;
    setSystemTime(new Date(clock));
    userinfoCalls = 0;
    const { db, stamps } = recordingDb();
    const context = () =>
      ({
        request: new Request("http://vortex.test/graphql", {
          headers: { authorization: "Bearer graphql-token" },
        }),
        db,
      }) as never;

    await resolveUser(context());

    // ten seconds later, served from the claims cache
    clock += 10_000;
    setSystemTime(new Date(clock));
    await resolveUser(context());

    expect(userinfoCalls).toBe(1);
    expect(stamps).toEqual([askedAt(ASKED_AT), askedAt(ASKED_AT)]);
  });
});
