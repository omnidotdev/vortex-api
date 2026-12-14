import { existsSync, readFileSync } from "node:fs";

import { cors } from "@elysiajs/cors";
import { yoga } from "@elysiajs/graphql-yoga";
import { useOpenTelemetry } from "@envelop/opentelemetry";
import { useParserCache } from "@envelop/parser-cache";
import { useValidationCache } from "@envelop/validation-cache";
import { useDisableIntrospection } from "@graphql-yoga/plugin-disable-introspection";
import { trace } from "@opentelemetry/api";
import api from "api";
import { sql } from "drizzle-orm";
import { Elysia } from "elysia";
import { isSafeError } from "grafast";
import { useGrafast } from "grafast/envelop";
import { GraphQLError } from "graphql";
import { maskError } from "graphql-yoga";
import { makeSchema } from "postgraphile";
import webhooks from "webhooks";

import { createRateLimit } from "rateLimit";
import {
  cacheClient,
  closeCache,
  initCache,
  isCacheConfigured,
} from "lib/cache";
import appConfig, { getEventsConfig } from "lib/config/app.config";
import {
  CORS_ALLOWED_ORIGINS,
  PLATFORM_ORG_ID,
  PORT,
  isDevEnv,
  isProdEnv,
  validateEnv,
} from "lib/config/env.config";
import { graphileBasePreset } from "lib/config/graphile.config";
import { generateRequestId } from "lib/context";
import { dbPool, pgPool } from "lib/db/db";
import seedCronWorkflows from "lib/db/seeds/cronWorkflows.seed";
import { seedEventSchemas } from "lib/db/seeds/eventSchema.seed";
import seedEventSubscriptions from "lib/db/seeds/eventSubscriptions.seed";
import seedEventWorkflows from "lib/db/seeds/eventWorkflows.seed";
import { seedIntegrationDefinitions } from "lib/db/seeds/integrationDefinitions.seed";
import { seedWorkflowTemplates } from "lib/db/seeds/workflowTemplates.seed";
import EventsClient from "lib/events";
import createGraphqlContext from "lib/graphql/createGraphqlContext";
import { armorPlugin, authenticationPlugin } from "lib/graphql/plugins";
import { createIntegrationIcons } from "lib/integrations/icons";
import logger from "lib/logger";
import { logSafeError, safeYogaLogger } from "lib/logging/logSafeError";
import {
  startEventLogRetention,
  stopEventLogRetention,
} from "lib/retention/eventLogRetention";
import Sentry from "lib/sentry";
import sealStoredTargets from "lib/subscriptions/sealStoredTargets";
import {
  startCronScheduler,
  startPollingScheduler,
  startStaleRunReaper,
  startWardenSyncPoller,
  stopCronScheduler,
  stopPollingScheduler,
  stopStaleRunReaper,
  stopWardenSyncPoller,
} from "lib/triggers";

// Fail fast on missing/invalid environment before standing up the server
validateEnv();

// Build the GraphQL schema at boot from the Postgraphile preset rather than
// importing a pre-compiled executable schema. This API's custom Grafast plans
// close over runtime singletons (e.g. the Warden `authorize` client in the
// Workflow plugin), which cannot be serialized by `exportSchema`; more
// importantly, a pre-compiled schema goes stale, so security-relevant preset
// changes (mutation lockdown, org scoping, column omits) would be silently
// inert in production until someone regenerated the artifact. Building here
// keeps the running schema in lockstep with `graphileBasePreset`.
const { schema } = await makeSchema(graphileBasePreset);

const commit = (() => {
  try {
    return readFileSync("/app/.git-sha", "utf-8").trim();
  } catch {
    return "unknown";
  }
})();

// Error tracking: OpenTelemetry traces/logs sent to HyperDX via instrumentation.ts

/**
 * Elysia server.
 */
const app = new Elysia({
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
  // Derive correlation ID from incoming request or generate a new one
  .derive(({ request }) => {
    const requestId =
      request.headers.get("X-Request-Id") || generateRequestId();
    return { requestId };
  })
  // Global error handler - errors are captured by OpenTelemetry instrumentation
  .onError(({ error, path }) => {
    Sentry.captureException(error, { extra: { path } });
    logger.error("Request error", {
      path,
      error: logSafeError(error),
    });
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
  .use(createRateLimit())
  // Health check endpoints
  .get("/health", () => ({
    status: "ok",
    timestamp: Date.now(),
    service: appConfig.name,
    commit,
  }))
  .get("/ready", async ({ set }) => {
    let database: "connected" | "disconnected" = "disconnected";
    let cache: "connected" | "disconnected" | "not_configured" =
      "not_configured";

    // Check database
    try {
      await dbPool.execute(sql`SELECT 1`);
      database = "connected";
    } catch {
      database = "disconnected";
    }

    // Check cache
    if (!isCacheConfigured()) {
      cache = "not_configured";
    } else if (cacheClient?.status === "ready") {
      try {
        await cacheClient.ping();
        cache = "connected";
      } catch {
        cache = "disconnected";
      }
    } else {
      cache = "disconnected";
    }

    // 503 if any required dependency is down
    // not_configured is acceptable (dev mode), only disconnected triggers 503
    const isReady = database === "connected" && cache !== "disconnected";

    if (!isReady) {
      set.status = 503;
    }

    return {
      status: isReady ? "ready" : "not ready",
      database,
      cache,
      version: appConfig.version,
      uptime: Math.floor(process.uptime()),
      timestamp: Date.now(),
    };
  })
  .use(api)
  .use(webhooks)
  // Integration icons Vortex serves itself (no third-party icon host)
  .use(createIntegrationIcons())
  .use(
    yoga({
      schema: schema as any,
      context: createGraphqlContext,
      graphiql: isDevEnv,
      // Yoga logs the original of every error it masks, and a failed query's
      // carries its parameters (event payloads, workflow definitions), so
      // errors are logged safely
      logging: safeYogaLogger,
      maskedErrors: isProdEnv && {
        maskError: (error: unknown, message: string, isDev?: boolean) => {
          // Allow Grafast SafeError messages through (designed to be user-facing)
          if (
            error instanceof GraphQLError &&
            error.originalError &&
            isSafeError(error.originalError)
          ) {
            return error;
          }

          return maskError(error, message, isDev);
        },
      },
      plugins: [
        ...armorPlugin,
        ...authenticationPlugin,
        // disable GraphQL schema introspection in production to mitigate reverse engineering
        isProdEnv && useDisableIntrospection(),
        isProdEnv &&
          // Record operation names and timing only: variables, results, the
          // document, and resolver args carry secrets and personal data. The global
          // provider is passed so spans never fall back to the plugin's console
          // exporter, which prints them into the logs
          useOpenTelemetry(
            {
              variables: false,
              result: false,
              document: false,
              resolvers: false,
            },
            trace.getTracerProvider(),
          ),
        // parser and validation caches recommended for Grafast (https://grafast.org/grafast/servers#envelop)
        useParserCache(),
        useValidationCache(),
        useGrafast(),
      ],
    }),
  )
  .listen(PORT);

logger.info("Elysia server running", {
  url: app.server?.url.toString().slice(0, -1),
});

logger.info("GraphQL Yoga API running", {
  url: `${app.server?.url}graphql`,
});

// Initialize cache for distributed locking (if configured)
await initCache();

// Seed integration definitions and event schemas (idempotent upsert on every startup)
seedIntegrationDefinitions(dbPool).catch((err) =>
  logger.error("Failed to seed integration definitions", {
    error: logSafeError(err),
  }),
);

if (PLATFORM_ORG_ID) {
  seedEventSchemas(dbPool, PLATFORM_ORG_ID).catch((err) =>
    logger.error("Failed to seed event schemas", {
      error: logSafeError(err),
    }),
  );
}

seedWorkflowTemplates(dbPool).catch((err) =>
  logger.error("Failed to seed workflow templates", {
    error: logSafeError(err),
  }),
);

if (PLATFORM_ORG_ID) {
  seedCronWorkflows(dbPool, PLATFORM_ORG_ID).catch((err) =>
    logger.error("Failed to seed cron workflows", {
      error: logSafeError(err),
    }),
  );

  seedEventWorkflows(dbPool, PLATFORM_ORG_ID).catch((err) =>
    logger.error("Failed to seed event workflows", {
      error: logSafeError(err),
    }),
  );

  seedEventSubscriptions(dbPool, PLATFORM_ORG_ID).catch((err) =>
    logger.error("Failed to seed event subscriptions", {
      error: logSafeError(err),
    }),
  );
}

// Seal subscription target URLs stored before sealing (idempotent)
sealStoredTargets(dbPool).catch((err) =>
  logger.error("Failed to seal stored subscription targets", {
    error: err instanceof Error ? err.name : typeof err,
  }),
);

// Initialize events client (if configured)
let eventsClient: EventsClient | null = null;
const eventsConfig = getEventsConfig();

if (eventsConfig) {
  eventsClient = new EventsClient(eventsConfig);
  await eventsClient.initialize();
} else {
  logger.warn("EVENTS_URL not set, event streaming disabled");
}

export { eventsClient };

// Start cron scheduler for scheduled workflow triggers
startCronScheduler();

// Start polling scheduler for HTTP polling triggers
startPollingScheduler();

// Start stale run reaper for detecting timed-out executions
startStaleRunReaper();

// Start event log retention sweep to bound unbounded event_log growth
startEventLogRetention();

// Start Warden sync poller for retrying failed authorization tuple writes
startWardenSyncPoller();

/**
 * Graceful shutdown handler.
 */
const shutdown = async (signal: string) => {
  logger.info("Shutting down gracefully", { signal });

  // Stop accepting new connections
  app.stop();

  // Stop cron scheduler
  stopCronScheduler();

  // Stop polling scheduler
  stopPollingScheduler();

  // Stop stale run reaper
  stopStaleRunReaper();

  // Stop event log retention sweep
  stopEventLogRetention();

  // Stop Warden sync poller
  stopWardenSyncPoller();

  // Close events client
  eventsClient?.close();

  // Close cache connection
  await closeCache();

  // Close database pool
  await pgPool.end();

  logger.info("Shutdown complete");
  process.exit(0);
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
