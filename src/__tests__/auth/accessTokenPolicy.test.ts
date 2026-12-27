/**
 * Vortex's Gatekeeper access token policy, driven through the GraphQL user
 * resolver and the REST session check: a JWT must name Vortex in its audience
 * and an opaque token must come from Vortex's own client. `log` mode (the
 * default) accepts a token refused only by that policy (an ID token too, as
 * before) and warns; `enforce` refuses it. Forged tokens and userinfo
 * refusals are refused in both modes. In a userinfo outage GraphQL answers
 * that the session cannot be confirmed, never that the caller is signed out
 */

import {
  afterEach,
  beforeAll,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";

import validateSession, { createVortexTokenVerifier } from "lib/auth/session";
import { createResolveUser } from "lib/graphql/plugins/authentication.plugin";
import logger from "lib/logger";

import type { JWTPayload, JWTVerifyGetKey } from "jose";
import type { dbPool } from "lib/db/db";

const ISSUER = "https://identity.omni.dev";
const VORTEX = "https://api.vortex.omni.dev";
const VORTEX_CLIENT = "vortex-app-client";
const OTHER_API = "https://api.keystone.omni.dev";
const MCP = "https://mcp.runa.omni.dev";
const OMNI_CLAIMS_ORGANIZATIONS =
  "https://manifold.omni.dev/@omni/claims/organizations";

let privateKey: CryptoKey;
let strangerKey: CryptoKey;
let jwks: JWTVerifyGetKey;

beforeAll(async () => {
  const pair = await generateKeyPair("EdDSA");
  privateKey = pair.privateKey;
  strangerKey = (await generateKeyPair("EdDSA")).privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "EdDSA" };
  jwks = createLocalJWKSet({ keys: [jwk] });
});

afterEach(() => {
  setSystemTime();
});

/** A token signed the way Gatekeeper signs one */
const sign = (payload: JWTPayload, key: CryptoKey = privateKey) =>
  new SignJWT(payload)
    .setProtectedHeader({ alg: "EdDSA", kid: "k1" })
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(key);

/** A Gatekeeper access token minted for `resource` */
const accessToken = (
  resource: string,
  overrides: JWTPayload = {},
  key: CryptoKey = privateKey,
) =>
  sign(
    {
      iss: ISSUER,
      sub: "idp-alice",
      aud: [resource, `${ISSUER}/oauth2/userinfo`],
      azp: VORTEX_CLIENT,
      scope: "openid profile email organization",
      ...overrides,
    },
    key,
  );

/** A Gatekeeper ID token: audience is the client id, no scope */
const idToken = () =>
  sign({
    iss: ISSUER,
    sub: "idp-alice",
    aud: VORTEX_CLIENT,
    email: "alice@test.local",
  });

/** Database the resolver and session check write the user and memberships to */
const fakeDb = () =>
  ({
    query: {
      userTable: {
        findFirst: async () => ({
          id: "local-alice",
          identityProviderId: "idp-alice",
        }),
      },
    },
    insert: () => ({
      values: () => ({
        onConflictDoUpdate: () =>
          Object.assign(Promise.resolve(), {
            returning: async () => [
              { id: "local-alice", identityProviderId: "idp-alice" },
            ],
          }),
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
    select: () => ({ from: () => ({ where: async () => [] }) }),
  }) as unknown as typeof dbPool;

type Userinfo = "ok" | "refused" | "down";

/** Both auth paths on Vortex's token check, against a fake userinfo */
const setup = (mode: string | undefined, userinfo: Userinfo = "ok") => {
  const calls: string[] = [];
  const warnings: string[] = [];
  let state = userinfo;
  const verify = createVortexTokenVerifier({
    authBaseUrl: ISSUER,
    clientIds: `${VORTEX_CLIENT},vortex-cli-client`,
    mode,
    jwks,
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const token = String(headers.Authorization).replace("Bearer ", "");
      calls.push(token);
      if (state === "down") return new Response("", { status: 503 });
      if (state === "refused") return new Response("", { status: 401 });
      // An opaque token's issuing client travels in userinfo's `azp`
      return Response.json({
        sub: "idp-alice",
        email: "alice@test.local",
        azp: token.startsWith("opaque-foreign")
          ? "keystone-client"
          : VORTEX_CLIENT,
        [OMNI_CLAIMS_ORGANIZATIONS]: [
          { id: "org-a", slug: "a", type: "team", roles: ["member"] },
        ],
      });
    }) as typeof fetch,
    logger: { info: () => {}, warn: (message) => warnings.push(message) },
  });
  const resolveUser = createResolveUser(verify) as unknown as (
    ctx: unknown,
  ) => Promise<{ id: string } | null>;

  /** The user GraphQL resolves for `token`, or null */
  const graphql = async (token: string) =>
    (
      await resolveUser({
        request: new Request("http://vortex.test/graphql", {
          headers: { authorization: `Bearer ${token}` },
        }),
        db: fakeDb(),
      })
    )?.id ?? null;

  /** The workspace the REST session check resolves for `token`, or null */
  const rest = async (token: string) =>
    (
      await validateSession(`Bearer ${token}`, "org-a", {
        db: fakeDb(),
        verify,
      })
    )?.organizationId ?? null;

  return {
    graphql,
    rest,
    calls,
    warnings,
    setUserinfo: (next: Userinfo) => {
      state = next;
    },
  };
};

describe("access token policy", () => {
  for (const mode of ["log", "enforce"]) {
    test(`accepts a JWT minted for Vortex in ${mode} mode`, async () => {
      const { graphql, rest, warnings } = setup(mode);
      const token = await accessToken(VORTEX);

      expect(await graphql(token)).toBe("local-alice");
      expect(await rest(token)).toBe("org-a");
      expect(warnings).toEqual([]);
    });

    test(`accepts an opaque token from Vortex's own client in ${mode} mode`, async () => {
      const { graphql, rest, warnings } = setup(mode);

      expect(await graphql(`opaque-own-${mode}`)).toBe("local-alice");
      expect(await rest(`opaque-own-rest-${mode}`)).toBe("org-a");
      expect(warnings).toEqual([]);
    });

    test(`refuses a JWT signed by another key in ${mode} mode`, async () => {
      const { graphql, rest, calls } = setup(mode);
      const token = await accessToken(VORTEX, {}, strangerKey);

      expect(await graphql(token)).toBeNull();
      expect(await rest(token)).toBeNull();
      expect(calls).toEqual([]);
    });

    test(`refuses a token userinfo refuses in ${mode} mode`, async () => {
      const { graphql, rest } = setup(mode, "refused");
      const token = await accessToken(VORTEX);

      expect(await graphql(token)).toBeNull();
      expect(await rest(token)).toBeNull();
    });
  }

  for (const [label, audience] of [
    ["another API's", OTHER_API],
    ["an MCP server's", MCP],
  ] as const) {
    test(`accepts ${label} JWT in log mode and warns with its aud and azp`, async () => {
      const { graphql, rest, warnings } = setup("log");
      const token = await accessToken(audience, { azp: "other-client" });

      expect(await graphql(token)).toBe("local-alice");
      expect(await rest(token)).toBe("org-a");
      // One warning per reason, audience and client, however often it is seen
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("INVALID_TOKEN_AUDIENCE");
      expect(warnings[0]).toContain(audience);
      expect(warnings[0]).toContain("other-client");
      expect(warnings[0]).not.toContain(token);
    });

    test(`refuses ${label} JWT in enforce mode without asking userinfo`, async () => {
      const { graphql, rest, calls } = setup("enforce");
      const token = await accessToken(audience);

      expect(await graphql(token)).toBeNull();
      expect(await rest(token)).toBeNull();
      expect(calls).toEqual([]);
    });
  }

  test("refuses an ID token in enforce mode without asking userinfo", async () => {
    const { graphql, rest, calls } = setup("enforce");
    const token = await idToken();

    expect(await graphql(token)).toBeNull();
    expect(await rest(token)).toBeNull();
    expect(calls).toEqual([]);
  });

  test("leaves an ID token to userinfo in log mode, as before, and warns", async () => {
    const { graphql, calls, warnings } = setup("log");

    expect(await graphql(await idToken())).toBe("local-alice");
    expect(calls).toHaveLength(1);
    expect(warnings).toHaveLength(1);
  });

  test("accepts an opaque token from another client in log mode and warns", async () => {
    const { graphql, warnings } = setup("log");

    expect(await graphql("opaque-foreign-log")).toBe("local-alice");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("INVALID_TOKEN_CLIENT");
    expect(warnings[0]).toContain("keystone-client");
  });

  test("refuses an opaque token from another client in enforce mode", async () => {
    const { graphql, rest } = setup("enforce");

    expect(await graphql("opaque-foreign-enforce")).toBeNull();
    expect(await rest("opaque-foreign-enforce-rest")).toBeNull();
  });

  test("defaults to log mode when AUTH_AUDIENCE_MODE is unset", async () => {
    const consoleWarn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { graphql, warnings } = setup(undefined);

      expect(await graphql(await accessToken(OTHER_API))).toBe("local-alice");
      expect(warnings).toHaveLength(1);
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining("AUTH_AUDIENCE_MODE not set"),
      );
    } finally {
      consoleWarn.mockRestore();
    }
  });

  test("serves a token's last verified claims through a userinfo outage", async () => {
    const { graphql, rest, setUserinfo } = setup("enforce");
    const token = await accessToken(VORTEX);
    const start = Date.now();

    expect(await graphql(token)).toBe("local-alice");

    // Past the 30 second cache, userinfo is asked again and cannot answer
    setUserinfo("down");
    setSystemTime(new Date(start + 31_000));

    expect(await graphql(token)).toBe("local-alice");
    expect(await rest(token)).toBe("org-a");
  });

  test("never accepts a token userinfo cannot check, nor signs GraphQL out", async () => {
    const { graphql, rest } = setup("enforce", "down");
    const token = await accessToken(VORTEX);

    await expect(graphql(token)).rejects.toMatchObject({
      extensions: { code: "SERVICE_UNAVAILABLE" },
    });
    expect(await rest(token)).toBeNull();
  });

  test("refuses a JWT signed with another algorithm, even with a trusted key id", async () => {
    const { graphql, rest, calls } = setup("enforce");
    const { privateKey: rsaKey } = await generateKeyPair("RS256");
    const token = await new SignJWT({
      iss: ISSUER,
      sub: "idp-alice",
      aud: VORTEX,
      azp: VORTEX_CLIENT,
      scope: "openid",
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(rsaKey);

    expect(await graphql(token)).toBeNull();
    expect(await rest(token)).toBeNull();
    expect(calls).toEqual([]);
  });

  test("refuses every opaque token in enforce mode when AUTH_CLIENT_IDS is unset, and logs an error", async () => {
    const loggedError = spyOn(logger, "error").mockImplementation(() => {});
    const loggedInfo = spyOn(logger, "info").mockImplementation(() => {});
    try {
      let userinfoCalls = 0;
      const verify = createVortexTokenVerifier({
        authBaseUrl: ISSUER,
        mode: "enforce",
        jwks,
        fetch: (async () => {
          userinfoCalls++;
          return Response.json({ sub: "idp-alice", azp: VORTEX_CLIENT });
        }) as unknown as typeof fetch,
      });

      await expect(verify("opaque-unbound")).rejects.toThrow();
      expect(userinfoCalls).toBe(0);
      expect(loggedError).toHaveBeenCalledWith(
        expect.stringContaining("AUTH_CLIENT_IDS"),
      );
    } finally {
      loggedError.mockRestore();
      loggedInfo.mockRestore();
    }
  });
});
