/**
 * Bind an OAuth state to the browser that started the flow.
 *
 * The state row proves a flow was started, but not by whom: anyone holding the
 * provider URL could finish it, so a link to another workspace's flow would
 * connect the clicker's provider account into that workspace. Starting a flow
 * therefore also sets an httpOnly cookie carrying the state, and the callback
 * only proceeds when the browser presents it.
 *
 * - `SameSite=Lax` so the cookie rides along on the provider's top-level
 *   redirect back to the callback, and on no cross-site subrequest
 * - `__Host-` prefix (on HTTPS) so a sibling subdomain cannot plant it
 * - one cookie per flow, so two flows in two tabs do not overwrite each other
 */

import { createHash, timingSafeEqual } from "node:crypto";

/** Matches the state row's lifetime */
const STATE_COOKIE_MAX_AGE_SECONDS = 10 * 60;

interface StateCookieOptions {
  /** Whether the callback is served over HTTPS */
  secure: boolean;
}

const cookieName = (state: string, { secure }: StateCookieOptions): string =>
  `${secure ? "__Host-" : ""}vortex_oauth_${createHash("sha256")
    .update(state)
    .digest("hex")
    .slice(0, 32)}`;

const serialize = (
  name: string,
  value: string,
  maxAge: number,
  { secure }: StateCookieOptions,
): string =>
  [
    `${name}=${value}`,
    "Path=/",
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ].join("; ");

/** `Set-Cookie` value that binds `state` to the current browser */
export const buildStateCookie = (
  state: string,
  options: StateCookieOptions,
): string =>
  serialize(
    cookieName(state, options),
    state,
    STATE_COOKIE_MAX_AGE_SECONDS,
    options,
  );

/** `Set-Cookie` value that removes the binding once the flow is done */
export const clearStateCookie = (
  state: string,
  options: StateCookieOptions,
): string => serialize(cookieName(state, options), "", 0, options);

/** Whether the request's `Cookie` header carries the binding for `state` */
export const hasStateCookie = (
  cookieHeader: string | null | undefined,
  state: string,
  options: StateCookieOptions,
): boolean => {
  if (!cookieHeader || !state) return false;

  const name = cookieName(state, options);
  const value = cookieHeader
    .split(";")
    .map((pair) => pair.trim())
    .find((pair) => pair.startsWith(`${name}=`))
    ?.slice(name.length + 1);
  if (!value) return false;

  const expected = Buffer.from(state);
  const actual = Buffer.from(value);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
};

/** Whether OAuth callbacks are served over HTTPS, given the callback URL */
export const isSecureCallbackUrl = (callbackUrl: string): boolean =>
  new URL(callbackUrl).protocol === "https:";
