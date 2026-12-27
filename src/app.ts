import { existsSync } from "node:fs";

import { cors } from "@elysiajs/cors";
import { Elysia } from "elysia";

import { createRateLimit } from "rateLimit";
import { CORS_ALLOWED_ORIGINS, isDevEnv } from "lib/config/env.config";
import { generateRequestId } from "lib/context";
import errorHandler from "lib/errors/errorHandler";

/**
 * The Elysia app every route is mounted on (see server.ts), with the plugins
 * that sit in front of them. Apart from the server so tests can mount a route
 * of their own behind the real ones
 */
const createApp = () =>
  new Elysia({
    serve: {
      maxRequestBodySize: 1_048_576,
      // Local-dev HTTPS only, and only when the cert files are actually present.
      // In production the api sits behind the TLS-terminating ingress, so it
      // serves plain HTTP; passing a non-existent keyFile crashes Bun.serve on
      // bun >= 1.3.14 ("Unable to access keyFile path").
      // https://elysiajs.com/patterns/configuration#serve-tls
      ...(isDevEnv &&
        existsSync("key.pem") &&
        existsSync("cert.pem") && {
          tls: {
            certFile: "cert.pem",
            keyFile: "key.pem",
          },
        }),
    },
  })
    // Generic answer to unexpected errors, ahead of the rate limiter and routes
    .use(errorHandler)
    // Derive correlation ID from incoming request or generate a new one
    .derive(({ request }) => {
      const requestId =
        request.headers.get("X-Request-Id") || generateRequestId();
      return { requestId };
    })
    // Security headers middleware
    .onAfterHandle(({ set, requestId }) => {
      set.headers["X-Content-Type-Options"] = "nosniff";
      set.headers["X-Frame-Options"] = "DENY";
      set.headers["X-XSS-Protection"] = "1; mode=block";
      set.headers["Referrer-Policy"] = "strict-origin-when-cross-origin";
      set.headers["Strict-Transport-Security"] =
        "max-age=31536000; includeSubDomains";
      set.headers["X-Request-Id"] = requestId;
    })
    .use(
      cors({
        origin: CORS_ALLOWED_ORIGINS!
          .split(",")
          .map((o) => o.trim())
          .filter(Boolean),
        credentials: true,
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allowedHeaders: [
          "Content-Type",
          "Authorization",
          "X-Request-Id",
          "X-Organization-Id",
          "X-Vortex-Demo",
        ],
      }),
    )
    // Rate limiting: 100 requests per minute per IP (see createRateLimit)
    .use(createRateLimit());

export default createApp;
