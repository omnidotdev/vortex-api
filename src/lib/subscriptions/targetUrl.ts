/**
 * Subscription target URL sealing.
 *
 * A target URL can itself be a credential: chat incoming webhooks embed their
 * token in the path, so anyone who reads the URL can post to the channel. The
 * URL is therefore stored sealed (AES-256-GCM under `ENCRYPTION_KEY`) and only
 * the delivery path (the worker, and the API's test delivery) opens it. Every
 * read surface returns the `targetHint` instead, a masked form that identifies
 * the endpoint without revealing its secret.
 *
 * Without `ENCRYPTION_KEY` (local development only, production refuses to
 * boot) URLs are stored as given and a startup warning says so. When the key
 * is set, a URL is never stored unsealed: a bad key fails the write
 */

import { decrypt, encrypt } from "lib/crypto/encryption";

/**
 * Prefix of a sealed target. A target URL is always http(s), so a stored
 * value with this prefix is unambiguously sealed; anything else is a legacy
 * or unencrypted plaintext URL
 */
export const SEALED_PREFIX = "enc:v1:";

/** Whether a stored target is sealed */
export const isSealedTargetUrl = (stored: string): boolean =>
  stored.startsWith(SEALED_PREFIX);

/** Whether target URLs are sealed on write (an encryption key is configured) */
export const canSealTargetUrls = (): boolean => !!process.env.ENCRYPTION_KEY;

/**
 * Seal a target URL for storage. Returns the URL unchanged only when no
 * encryption key is configured; an already sealed value is kept as is
 */
export const sealTargetUrl = (targetUrl: string): string => {
  if (isSealedTargetUrl(targetUrl) || !canSealTargetUrls()) return targetUrl;
  return `${SEALED_PREFIX}${encrypt(targetUrl)}`;
};

/**
 * Open a stored target for delivery. Plaintext (legacy) values pass through,
 * so subscriptions stored before sealing keep delivering. Throws when a sealed
 * value cannot be decrypted (missing or mismatched key)
 */
export const openTargetUrl = (stored: string): string =>
  isSealedTargetUrl(stored)
    ? decrypt(stored.slice(SEALED_PREFIX.length))
    : stored;

/**
 * Masked form of a target URL, safe to show and log: the host plus the last
 * four characters of the path and query, e.g. `hooks.slack.com/...a1B2`. It
 * has no scheme, so it can never be mistaken for (or written back as) a
 * deliverable target
 */
export const targetHint = (targetUrl: string): string => {
  let url: URL;
  try {
    url = new URL(targetUrl);
  } catch {
    return "invalid";
  }
  const rest = `${url.pathname}${url.search}`.replace(/^\/$/, "");
  if (rest.length <= 8) return url.host;
  return `${url.host}/...${rest.slice(-4)}`;
};

/**
 * Column values for storing a target URL: the sealed URL and its hint,
 * written together so the hint always describes the stored target
 */
export const targetColumns = (
  targetUrl: string,
): { targetUrl: string; targetHint: string } => ({
  targetUrl: sealTargetUrl(targetUrl),
  targetHint: targetHint(targetUrl),
});
