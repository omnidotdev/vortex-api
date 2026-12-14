import { rateLimit } from "elysia-rate-limit";

import isServiceKeyRequest from "lib/auth/isServiceKeyRequest";
import {
  EMAIL_SUPPRESSION_LOOKUP_KEY,
  INTERNAL_API_SECRET,
  INTERNAL_API_SECRET_PREVIOUS,
} from "lib/config/env.config";
import { isSuppressionLookupRequest } from "routes/emailSuppressions";

import type { Options } from "elysia-rate-limit";

/**
 * Whether a request is an entitlement delivery from Aether. The worker sends
 * every delivery from one egress IP, so a catalog change that touches many
 * accounts arrives as a burst from a single address; an IP limit would only
 * delay the cache invalidation and pile up retries. The route is authenticated
 * by its HMAC signature, and an unsigned or forged request is rejected before
 * it does any work
 */
const isEntitlementsWebhookRequest = (method: string, pathname: string) =>
  method === "POST" && pathname === "/webhooks/entitlements";

/**
 * Whether a request skips the per-IP limit: health checks, first-party
 * services (see isServiceKeyRequest), the worker's suppression lookups (see
 * isSuppressionLookupRequest), and signed entitlement deliveries
 */
const isRateLimitExempt = (req: Request): boolean => {
  const url = new URL(req.url);
  const authorization = req.headers.get("authorization");

  return (
    url.pathname === "/health" ||
    url.pathname === "/ready" ||
    isEntitlementsWebhookRequest(req.method, url.pathname) ||
    isServiceKeyRequest(authorization, [
      INTERNAL_API_SECRET,
      INTERNAL_API_SECRET_PREVIOUS,
    ]) ||
    isSuppressionLookupRequest(
      url.pathname,
      authorization,
      EMAIL_SUPPRESSION_LOOKUP_KEY,
    )
  );
};

/**
 * Rate limiting: 100 requests per minute per client IP, except exempt requests
 * (see isRateLimitExempt)
 * @param overrides - Option overrides, for tests
 */
export const createRateLimit = (overrides: Partial<Options> = {}) =>
  rateLimit({
    max: 100,
    duration: 60_000,
    generator: (req) =>
      req.headers.get("cf-connecting-ip") ??
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
      req.headers.get("x-real-ip") ??
      "unknown",
    skip: isRateLimitExempt,
    ...overrides,
  });
