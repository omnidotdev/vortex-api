/**
 * An OAuth flow may only be finished by the browser that started it. Starting
 * a flow sets an httpOnly cookie bound to its state; the callback refuses a
 * state the browser does not hold the cookie for, before the state is looked
 * up or consumed
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import oauthRoutes from "lib/oauth/routes";
import {
  buildStateCookie,
  clearStateCookie,
  hasStateCookie,
  isSecureCallbackUrl,
} from "lib/oauth/stateCookie";

const STATE = "s".repeat(43);
const secure = { secure: true };
const insecure = { secure: false };

/** `name=value` of a `Set-Cookie` value, as a browser would send it back */
const asRequestCookie = (setCookie: string) => setCookie.split(";")[0];

describe("state cookie", () => {
  it("is httpOnly, Lax, host-bound and short-lived on HTTPS", () => {
    const cookie = buildStateCookie(STATE, secure);

    expect(cookie.startsWith("__Host-vortex_oauth_")).toBe(true);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("Max-Age=600");
    expect(cookie).not.toContain("Domain=");
  });

  it("drops the __Host- prefix and Secure on plain HTTP (local dev)", () => {
    const cookie = buildStateCookie(STATE, insecure);

    expect(cookie.startsWith("vortex_oauth_")).toBe(true);
    expect(cookie).not.toContain("Secure");
  });

  it("matches only the state it was issued for", () => {
    const header = `other=1; ${asRequestCookie(buildStateCookie(STATE, secure))}`;

    expect(hasStateCookie(header, STATE, secure)).toBe(true);
    expect(hasStateCookie(header, "t".repeat(43), secure)).toBe(false);
    expect(hasStateCookie(undefined, STATE, secure)).toBe(false);
    expect(hasStateCookie("", STATE, secure)).toBe(false);
  });

  it("rejects a cookie under the right name carrying another value", () => {
    const [name] = asRequestCookie(buildStateCookie(STATE, secure)).split("=");

    expect(hasStateCookie(`${name}=forged`, STATE, secure)).toBe(false);
  });

  it("is cleared with an expired cookie of the same name", () => {
    const set = buildStateCookie(STATE, secure);
    const cleared = clearStateCookie(STATE, secure);

    expect(cleared.split("=")[0]).toBe(set.split("=")[0]);
    expect(cleared).toContain("Max-Age=0");
  });

  it("reads the scheme from the callback URL", () => {
    expect(isSecureCallbackUrl("https://api.example.test/cb")).toBe(true);
    expect(isSecureCallbackUrl("http://localhost:4222/cb")).toBe(false);
  });
});

const callback = (cookie?: string) =>
  oauthRoutes.handle(
    new Request(
      `http://localhost/api/v1/oauth/github/callback?code=code&state=${STATE}`,
      { headers: cookie ? { cookie } : {} },
    ),
  );

const errorCode = (response: Response) =>
  new URL(response.headers.get("location") ?? "http://x/").searchParams.get(
    "error",
  );

describe("GET /api/v1/oauth/:provider/callback", () => {
  it("refuses a state the browser was not given, before looking it up", async () => {
    const response = await callback();

    expect(response.status).toBe(302);
    expect(errorCode(response)).toBe("invalid_state");
  });

  it("refuses another flow's cookie", async () => {
    const response = await callback(
      asRequestCookie(buildStateCookie("t".repeat(43), insecure)),
    );

    expect(errorCode(response)).toBe("invalid_state");
  });

  it("lets the starting browser through to the state check and clears its cookie", async () => {
    const response = await callback(
      asRequestCookie(buildStateCookie(STATE, insecure)),
    );

    // The state itself is unknown here, so the flow still fails, but past
    // the browser check
    expect(errorCode(response)).toBe("callback_failed");
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});

describe("authorization entry points", () => {
  const source = readFileSync(
    join(import.meta.dirname, "..", "lib", "oauth", "routes.ts"),
    "utf-8",
  );

  it("binds the state to the browser when a flow starts", () => {
    expect(source.match(/buildStateCookie\(\s*result\.state/g)).toHaveLength(1);
  });

  it("has no redirecting GET entry point the browser binding cannot follow", async () => {
    const response = await oauthRoutes.handle(
      new Request(
        "http://localhost/api/v1/oauth/github/authorize?organizationId=o&definitionId=github",
      ),
    );

    expect(response.status).toBe(404);
  });
});
