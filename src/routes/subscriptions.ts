import { and, count, eq, sql } from "drizzle-orm";
import { Elysia, t } from "elysia";

import resolveAuth from "lib/auth/resolveAuth";
import { recordUsage } from "lib/billing";
import { dbPool as db } from "lib/db/db";
import {
  eventSubscriptionTable,
  subscriptionDeliveryTable,
} from "lib/db/schema";
import { FEATURE_KEYS } from "lib/entitlements/constants";
import { getPlanLimit } from "lib/entitlements/enforce";
import logger from "lib/logger";
import describeError from "lib/logging/describeError";
import { guardedFetch } from "lib/ssrf";
import { isValidCondition } from "lib/subscriptions/condition";
import { openTargetUrl, targetColumns } from "lib/subscriptions/targetUrl";
import validateTargetUrl from "lib/validation/validateTargetUrl";
import authorize from "lib/warden/authorize";

/**
 * Generate a cryptographically random HMAC secret.
 */
const generateHmacSecret = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

/** Longest accepted CEL condition, a guard against pathological expressions */
const MAX_CONDITION_LENGTH = 2000;

/**
 * Host of a target URL for logs. A target URL can itself be a credential (a
 * chat incoming webhook embeds its token in the path), so only the host is
 * ever logged
 */
const targetHost = (targetUrl: string): string => {
  try {
    return new URL(targetUrl).host;
  } catch {
    return "invalid";
  }
};

/**
 * Whether the caller's subscription count is held to the Vortex plan limit.
 * The internal service key is exempt: first-party products manage
 * subscriptions for their own workspaces (e.g. Channel automations) and
 * enforce their own plan caps, so the platform org's Vortex plan must not cap
 * them
 */
const isPlanLimited = (authInfo: { isServiceKey?: boolean }): boolean =>
  authInfo.isServiceKey !== true;

/**
 * Webhook subscription management routes.
 *
 * Create, list, update, and delete event subscriptions for HMAC-signed
 * webhook delivery. Subscriptions match events by source/type glob patterns
 * and deliver payloads to configured HTTPS endpoints.
 */
const subscriptionRoutes = new Elysia({ prefix: "/subscriptions" })
  /**
   * Create a new event subscription.
   * POST /api/v1/subscriptions
   */
  .post(
    "/",
    async ({ body, headers, status }) => {
      const authInfo = await resolveAuth(headers.authorization);
      if (!authInfo)
        return status(401, { error: "Invalid or missing credentials" });

      const { organizationId } = authInfo;

      // Verify Warden authorization (member required for create)
      if (authInfo.userId) {
        const allowed = await authorize(
          authInfo.idpUserId!,
          "organization",
          organizationId,
          "member",
        );
        if (!allowed) {
          return status(403, { error: "Forbidden: insufficient permissions" });
        }
      }

      // Enforce subscription plan limit
      if (isPlanLimited(authInfo)) {
        const [subLimit, existingSubs] = await Promise.all([
          getPlanLimit(organizationId, FEATURE_KEYS.MAX_SUBSCRIPTIONS),
          db
            .select({ count: count() })
            .from(eventSubscriptionTable)
            .where(eq(eventSubscriptionTable.organizationId, organizationId)),
        ]);

        if (subLimit !== -1 && (existingSubs[0]?.count ?? 0) >= subLimit) {
          return status(403, {
            error: `Plan limit reached: subscriptions (${existingSubs[0]?.count ?? 0}/${subLimit}). Upgrade your plan to continue.`,
          });
        }
      }

      if (body.condition && !isValidCondition(body.condition)) {
        return status(400, { error: "Invalid condition" });
      }

      try {
        await validateTargetUrl(body.targetUrl);
      } catch (err) {
        return status(400, {
          error: err instanceof Error ? err.message : "Invalid target URL",
        });
      }

      const hmacSecret = body.hmacSecret || generateHmacSecret();

      const [subscription] = await db
        .insert(eventSubscriptionTable)
        .values({
          organizationId,
          name: body.name,
          description: body.description,
          sourcePattern: body.sourcePattern,
          typePattern: body.typePattern,
          condition: body.condition,
          ...targetColumns(body.targetUrl),
          hmacSecret,
          signatureHeader: body.signatureHeader ?? "x-vortex-signature",
          transform: body.transform,
          payloadMode: body.payloadMode ?? "data",
          maxRetries: body.maxRetries ?? 5,
          initialBackoffMs: body.initialBackoffMs ?? 1000,
          backoffMultiplier: body.backoffMultiplier ?? 2,
        })
        .returning();

      logger.info("Subscription created", {
        subscriptionId: subscription.id,
        organizationId,
        userId: authInfo.userId,
        typePattern: body.typePattern,
        targetHost: targetHost(body.targetUrl),
      });

      // Record usage to Aether (fire-and-forget)
      void recordUsage(
        "organization",
        organizationId,
        "subscription_mutations",
        1,
      );

      // Return hmacSecret only on creation. The target is returned as its
      // hint only: the sealed URL never leaves the delivery path
      const { targetUrl: _sealedTarget, ...created } = subscription;
      return {
        ...created,
        hmacSecret,
      };
    },
    {
      body: t.Object({
        name: t.String(),
        typePattern: t.String(),
        targetUrl: t.String(),
        condition: t.Optional(t.String({ maxLength: MAX_CONDITION_LENGTH })),
        description: t.Optional(t.String()),
        sourcePattern: t.Optional(t.String()),
        hmacSecret: t.Optional(t.String()),
        signatureHeader: t.Optional(t.String()),
        transform: t.Optional(t.String()),
        payloadMode: t.Optional(
          t.Union([t.Literal("data"), t.Literal("envelope")]),
        ),
        maxRetries: t.Optional(t.Number()),
        initialBackoffMs: t.Optional(t.Number()),
        backoffMultiplier: t.Optional(t.Number()),
      }),
    },
  )

  /**
   * Upsert a subscription by name (create or update).
   * PUT /api/v1/subscriptions/:name
   *
   * Preserves existing `hmacSecret` on update. Only returns
   * `hmacSecret` when a new subscription is created.
   */
  .put(
    "/:name",
    async ({ params, body, headers, status }) => {
      const authInfo = await resolveAuth(headers.authorization);
      if (!authInfo)
        return status(401, { error: "Invalid or missing credentials" });

      const { organizationId } = authInfo;

      // Verify Warden authorization (member required for upsert)
      if (authInfo.userId) {
        const allowed = await authorize(
          authInfo.idpUserId!,
          "organization",
          organizationId,
          "member",
        );
        if (!allowed) {
          return status(403, { error: "Forbidden: insufficient permissions" });
        }
      }

      if (body.condition && !isValidCondition(body.condition)) {
        return status(400, { error: "Invalid condition" });
      }

      try {
        await validateTargetUrl(body.targetUrl);
      } catch (err) {
        return status(400, {
          error: err instanceof Error ? err.message : "Invalid target URL",
        });
      }

      const [existing] = await db
        .select()
        .from(eventSubscriptionTable)
        .where(
          and(
            eq(eventSubscriptionTable.organizationId, organizationId),
            eq(eventSubscriptionTable.name, params.name),
          ),
        )
        .limit(1);

      if (!existing && isPlanLimited(authInfo)) {
        // Enforce subscription plan limit on create path
        const [subLimit, existingSubs] = await Promise.all([
          getPlanLimit(organizationId, FEATURE_KEYS.MAX_SUBSCRIPTIONS),
          db
            .select({ count: count() })
            .from(eventSubscriptionTable)
            .where(eq(eventSubscriptionTable.organizationId, organizationId)),
        ]);

        if (subLimit !== -1 && (existingSubs[0]?.count ?? 0) >= subLimit) {
          return status(403, {
            error: `Plan limit reached: subscriptions (${existingSubs[0]?.count ?? 0}/${subLimit}). Upgrade your plan to continue.`,
          });
        }
      }

      if (existing) {
        const updates: Record<string, unknown> = {
          typePattern: body.typePattern,
          sourcePattern: body.sourcePattern,
          condition: body.condition ?? null,
          ...targetColumns(body.targetUrl),
          signatureHeader: body.signatureHeader ?? "x-vortex-signature",
          transform: body.transform,
          payloadMode: body.payloadMode ?? "data",
          maxRetries: body.maxRetries ?? 5,
          initialBackoffMs: body.initialBackoffMs ?? 1000,
          backoffMultiplier: body.backoffMultiplier ?? 2,
          enabled: body.enabled ?? true,
          updatedAt: sql`now()`,
        };

        // Update HMAC secret if explicitly provided
        if (body.hmacSecret) updates.hmacSecret = body.hmacSecret;

        const [updated] = await db
          .update(eventSubscriptionTable)
          .set(updates)
          .where(eq(eventSubscriptionTable.id, existing.id))
          .returning({
            id: eventSubscriptionTable.id,
            name: eventSubscriptionTable.name,
          });

        logger.info("Subscription upserted (updated)", {
          subscriptionId: updated.id,
          organizationId,
          userId: authInfo.userId,
          name: params.name,
        });

        // Record usage to Aether (fire-and-forget)
        void recordUsage(
          "organization",
          organizationId,
          "subscription_mutations",
          1,
        );

        return { id: updated.id, created: false };
      }

      const hmacSecret = body.hmacSecret || generateHmacSecret();

      const [created] = await db
        .insert(eventSubscriptionTable)
        .values({
          organizationId,
          name: params.name,
          description: body.description,
          sourcePattern: body.sourcePattern,
          typePattern: body.typePattern,
          condition: body.condition,
          ...targetColumns(body.targetUrl),
          hmacSecret,
          signatureHeader: body.signatureHeader ?? "x-vortex-signature",
          transform: body.transform,
          payloadMode: body.payloadMode ?? "data",
          maxRetries: body.maxRetries ?? 5,
          initialBackoffMs: body.initialBackoffMs ?? 1000,
          backoffMultiplier: body.backoffMultiplier ?? 2,
        })
        .returning({
          id: eventSubscriptionTable.id,
          name: eventSubscriptionTable.name,
        });

      logger.info("Subscription upserted (created)", {
        subscriptionId: created.id,
        organizationId,
        userId: authInfo.userId,
        name: params.name,
      });

      // Record usage to Aether (fire-and-forget)
      void recordUsage(
        "organization",
        organizationId,
        "subscription_mutations",
        1,
      );

      return { id: created.id, created: true, hmacSecret };
    },
    {
      params: t.Object({ name: t.String() }),
      body: t.Object({
        typePattern: t.String(),
        targetUrl: t.String(),
        condition: t.Optional(t.String({ maxLength: MAX_CONDITION_LENGTH })),
        description: t.Optional(t.String()),
        sourcePattern: t.Optional(t.String()),
        hmacSecret: t.Optional(t.String()),
        signatureHeader: t.Optional(t.String()),
        transform: t.Optional(t.String()),
        payloadMode: t.Optional(
          t.Union([t.Literal("data"), t.Literal("envelope")]),
        ),
        maxRetries: t.Optional(t.Number()),
        initialBackoffMs: t.Optional(t.Number()),
        backoffMultiplier: t.Optional(t.Number()),
        enabled: t.Optional(t.Boolean()),
      }),
    },
  )

  /**
   * List event subscriptions (paginated).
   * GET /api/v1/subscriptions
   */
  .get(
    "/",
    async ({ query, headers, status }) => {
      const authInfo = await resolveAuth(headers.authorization);
      if (!authInfo)
        return status(401, { error: "Invalid or missing credentials" });

      const { organizationId } = authInfo;

      // Verify Warden authorization (member required for read)
      if (authInfo.userId) {
        const allowed = await authorize(
          authInfo.idpUserId!,
          "organization",
          organizationId,
          "member",
        );
        if (!allowed) return status(403, { error: "Access denied" });
      }

      const page = Number(query.page ?? 1);
      const limit = Math.min(Number(query.limit ?? 20), 100);
      const offset = (page - 1) * limit;

      const conditions = [
        eq(eventSubscriptionTable.organizationId, organizationId),
      ];

      const [subscriptions, totalResult] = await Promise.all([
        db
          .select({
            id: eventSubscriptionTable.id,
            organizationId: eventSubscriptionTable.organizationId,
            name: eventSubscriptionTable.name,
            description: eventSubscriptionTable.description,
            sourcePattern: eventSubscriptionTable.sourcePattern,
            typePattern: eventSubscriptionTable.typePattern,
            condition: eventSubscriptionTable.condition,
            targetHint: eventSubscriptionTable.targetHint,
            signatureHeader: eventSubscriptionTable.signatureHeader,
            transform: eventSubscriptionTable.transform,
            payloadMode: eventSubscriptionTable.payloadMode,
            maxRetries: eventSubscriptionTable.maxRetries,
            initialBackoffMs: eventSubscriptionTable.initialBackoffMs,
            backoffMultiplier: eventSubscriptionTable.backoffMultiplier,
            enabled: eventSubscriptionTable.enabled,
            createdAt: eventSubscriptionTable.createdAt,
            updatedAt: eventSubscriptionTable.updatedAt,
          })
          .from(eventSubscriptionTable)
          .where(and(...conditions))
          .orderBy(eventSubscriptionTable.createdAt)
          .limit(limit)
          .offset(offset),
        db
          .select({ count: count() })
          .from(eventSubscriptionTable)
          .where(and(...conditions)),
      ]);

      return {
        nodes: subscriptions,
        total: totalResult[0]?.count ?? 0,
        page,
        limit,
      };
    },
    {
      query: t.Object({
        page: t.Optional(t.String()),
        limit: t.Optional(t.String()),
      }),
    },
  )

  /**
   * Get subscription detail.
   * GET /api/v1/subscriptions/:id
   */
  .get(
    "/:id",
    async ({ params, headers, status }) => {
      const authInfo = await resolveAuth(headers.authorization);
      if (!authInfo)
        return status(401, { error: "Invalid or missing credentials" });

      const { organizationId } = authInfo;

      // Verify Warden authorization (member required for read)
      if (authInfo.userId) {
        const allowed = await authorize(
          authInfo.idpUserId!,
          "organization",
          organizationId,
          "member",
        );
        if (!allowed) return status(403, { error: "Access denied" });
      }

      const [subscription] = await db
        .select({
          id: eventSubscriptionTable.id,
          organizationId: eventSubscriptionTable.organizationId,
          name: eventSubscriptionTable.name,
          description: eventSubscriptionTable.description,
          sourcePattern: eventSubscriptionTable.sourcePattern,
          typePattern: eventSubscriptionTable.typePattern,
          condition: eventSubscriptionTable.condition,
          targetHint: eventSubscriptionTable.targetHint,
          signatureHeader: eventSubscriptionTable.signatureHeader,
          transform: eventSubscriptionTable.transform,
          payloadMode: eventSubscriptionTable.payloadMode,
          maxRetries: eventSubscriptionTable.maxRetries,
          initialBackoffMs: eventSubscriptionTable.initialBackoffMs,
          backoffMultiplier: eventSubscriptionTable.backoffMultiplier,
          enabled: eventSubscriptionTable.enabled,
          createdAt: eventSubscriptionTable.createdAt,
          updatedAt: eventSubscriptionTable.updatedAt,
        })
        .from(eventSubscriptionTable)
        .where(
          and(
            eq(eventSubscriptionTable.id, params.id),
            eq(eventSubscriptionTable.organizationId, organizationId),
          ),
        )
        .limit(1);

      if (!subscription) {
        return status(404, { error: "Subscription not found" });
      }

      return subscription;
    },
    {
      params: t.Object({ id: t.String() }),
    },
  )

  /**
   * Update subscription fields.
   * PATCH /api/v1/subscriptions/:id
   */
  .patch(
    "/:id",
    async ({ params, body, headers, status }) => {
      const authInfo = await resolveAuth(headers.authorization);
      if (!authInfo)
        return status(401, { error: "Invalid or missing credentials" });

      const { organizationId } = authInfo;

      // Verify Warden authorization (member required for update)
      if (authInfo.userId) {
        const allowed = await authorize(
          authInfo.idpUserId!,
          "organization",
          organizationId,
          "member",
        );
        if (!allowed) {
          return status(403, { error: "Forbidden: insufficient permissions" });
        }
      }

      // Verify subscription exists and belongs to org
      const [existing] = await db
        .select({ id: eventSubscriptionTable.id })
        .from(eventSubscriptionTable)
        .where(
          and(
            eq(eventSubscriptionTable.id, params.id),
            eq(eventSubscriptionTable.organizationId, organizationId),
          ),
        )
        .limit(1);

      if (!existing) {
        return status(404, { error: "Subscription not found" });
      }

      if (body.condition && !isValidCondition(body.condition)) {
        return status(400, { error: "Invalid condition" });
      }

      if (body.targetUrl !== undefined) {
        try {
          await validateTargetUrl(body.targetUrl);
        } catch (err) {
          return status(400, {
            error: err instanceof Error ? err.message : "Invalid target URL",
          });
        }
      }

      const updates: Record<string, unknown> = { updatedAt: new Date() };
      if (body.name !== undefined) updates.name = body.name;
      if (body.description !== undefined)
        updates.description = body.description;
      if (body.sourcePattern !== undefined)
        updates.sourcePattern = body.sourcePattern;
      if (body.typePattern !== undefined)
        updates.typePattern = body.typePattern;
      if (body.condition !== undefined) updates.condition = body.condition;
      if (body.targetUrl !== undefined)
        Object.assign(updates, targetColumns(body.targetUrl));
      if (body.signatureHeader !== undefined)
        updates.signatureHeader = body.signatureHeader;
      if (body.transform !== undefined) updates.transform = body.transform;
      if (body.payloadMode !== undefined)
        updates.payloadMode = body.payloadMode;
      if (body.maxRetries !== undefined) updates.maxRetries = body.maxRetries;
      if (body.initialBackoffMs !== undefined)
        updates.initialBackoffMs = body.initialBackoffMs;
      if (body.backoffMultiplier !== undefined)
        updates.backoffMultiplier = body.backoffMultiplier;
      if (body.enabled !== undefined) updates.enabled = body.enabled;

      const [updated] = await db
        .update(eventSubscriptionTable)
        .set(updates)
        .where(eq(eventSubscriptionTable.id, params.id))
        .returning({
          id: eventSubscriptionTable.id,
          organizationId: eventSubscriptionTable.organizationId,
          name: eventSubscriptionTable.name,
          description: eventSubscriptionTable.description,
          sourcePattern: eventSubscriptionTable.sourcePattern,
          typePattern: eventSubscriptionTable.typePattern,
          condition: eventSubscriptionTable.condition,
          targetHint: eventSubscriptionTable.targetHint,
          signatureHeader: eventSubscriptionTable.signatureHeader,
          transform: eventSubscriptionTable.transform,
          payloadMode: eventSubscriptionTable.payloadMode,
          maxRetries: eventSubscriptionTable.maxRetries,
          initialBackoffMs: eventSubscriptionTable.initialBackoffMs,
          backoffMultiplier: eventSubscriptionTable.backoffMultiplier,
          enabled: eventSubscriptionTable.enabled,
          createdAt: eventSubscriptionTable.createdAt,
          updatedAt: eventSubscriptionTable.updatedAt,
        });

      logger.info("Subscription updated", {
        subscriptionId: params.id,
        organizationId,
        userId: authInfo.userId,
        changedFields: Object.keys(body).filter(
          (k) => (body as Record<string, unknown>)[k] !== undefined,
        ),
      });

      return updated;
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        name: t.Optional(t.String()),
        description: t.Optional(t.String()),
        sourcePattern: t.Optional(t.String()),
        typePattern: t.Optional(t.String()),
        // null clears the condition
        condition: t.Optional(
          t.Union([t.String({ maxLength: MAX_CONDITION_LENGTH }), t.Null()]),
        ),
        targetUrl: t.Optional(t.String()),
        signatureHeader: t.Optional(t.String()),
        transform: t.Optional(t.String()),
        payloadMode: t.Optional(
          t.Union([t.Literal("data"), t.Literal("envelope")]),
        ),
        maxRetries: t.Optional(t.Number()),
        initialBackoffMs: t.Optional(t.Number()),
        backoffMultiplier: t.Optional(t.Number()),
        enabled: t.Optional(t.Boolean()),
      }),
    },
  )

  /**
   * Delete subscription.
   * DELETE /api/v1/subscriptions/:id
   */
  .delete(
    "/:id",
    async ({ params, headers, status }) => {
      const authInfo = await resolveAuth(headers.authorization);
      if (!authInfo)
        return status(401, { error: "Invalid or missing credentials" });

      const { organizationId } = authInfo;

      // Verify Warden authorization (admin required for delete)
      if (authInfo.userId) {
        const allowed = await authorize(
          authInfo.idpUserId!,
          "organization",
          organizationId,
          "admin",
        );
        if (!allowed) {
          return status(403, { error: "Forbidden: insufficient permissions" });
        }
      }

      const [deleted] = await db
        .delete(eventSubscriptionTable)
        .where(
          and(
            eq(eventSubscriptionTable.id, params.id),
            eq(eventSubscriptionTable.organizationId, organizationId),
          ),
        )
        .returning({ id: eventSubscriptionTable.id });

      if (!deleted) {
        return status(404, { error: "Subscription not found" });
      }

      logger.info("Subscription deleted", {
        subscriptionId: params.id,
        organizationId,
        userId: authInfo.userId,
      });

      // Record usage to Aether (fire-and-forget)
      void recordUsage(
        "organization",
        organizationId,
        "subscription_mutations",
        1,
      );

      return { success: true };
    },
    {
      params: t.Object({ id: t.String() }),
    },
  )

  /**
   * List delivery history for a subscription (paginated).
   * GET /api/v1/subscriptions/:id/deliveries
   */
  .get(
    "/:id/deliveries",
    async ({ params, query, headers, status }) => {
      const authInfo = await resolveAuth(headers.authorization);
      if (!authInfo)
        return status(401, { error: "Invalid or missing credentials" });

      const { organizationId } = authInfo;

      // Verify Warden authorization (member required for read)
      if (authInfo.userId) {
        const allowed = await authorize(
          authInfo.idpUserId!,
          "organization",
          organizationId,
          "member",
        );
        if (!allowed) return status(403, { error: "Access denied" });
      }

      // Verify subscription belongs to org
      const [subscription] = await db
        .select({ id: eventSubscriptionTable.id })
        .from(eventSubscriptionTable)
        .where(
          and(
            eq(eventSubscriptionTable.id, params.id),
            eq(eventSubscriptionTable.organizationId, organizationId),
          ),
        )
        .limit(1);

      if (!subscription) {
        return status(404, { error: "Subscription not found" });
      }

      const page = Number(query.page ?? 1);
      const limit = Math.min(Number(query.limit ?? 20), 100);
      const offset = (page - 1) * limit;

      const conditions = [
        eq(subscriptionDeliveryTable.subscriptionId, params.id),
      ];

      if (query.status) {
        conditions.push(eq(subscriptionDeliveryTable.status, query.status));
      }

      const [deliveries, totalResult] = await Promise.all([
        db
          .select()
          .from(subscriptionDeliveryTable)
          .where(and(...conditions))
          .orderBy(subscriptionDeliveryTable.createdAt)
          .limit(limit)
          .offset(offset),
        db
          .select({ count: count() })
          .from(subscriptionDeliveryTable)
          .where(and(...conditions)),
      ]);

      return {
        nodes: deliveries,
        total: totalResult[0]?.count ?? 0,
        page,
        limit,
      };
    },
    {
      params: t.Object({ id: t.String() }),
      query: t.Object({
        page: t.Optional(t.String()),
        limit: t.Optional(t.String()),
        status: t.Optional(t.String()),
      }),
    },
  )

  /**
   * Send a test delivery to verify the subscription endpoint.
   * POST /api/v1/subscriptions/:id/test
   */
  .post(
    "/:id/test",
    async ({ params, headers, status }) => {
      const authInfo = await resolveAuth(headers.authorization);
      if (!authInfo)
        return status(401, { error: "Invalid or missing credentials" });

      const { organizationId } = authInfo;

      // Verify Warden authorization (member required for test)
      if (authInfo.userId) {
        const allowed = await authorize(
          authInfo.idpUserId!,
          "organization",
          organizationId,
          "member",
        );
        if (!allowed) {
          return status(403, { error: "Forbidden: insufficient permissions" });
        }
      }

      const [subscription] = await db
        .select()
        .from(eventSubscriptionTable)
        .where(
          and(
            eq(eventSubscriptionTable.id, params.id),
            eq(eventSubscriptionTable.organizationId, organizationId),
          ),
        )
        .limit(1);

      if (!subscription) {
        return status(404, { error: "Subscription not found" });
      }

      // The sealed target is opened only here, for the outbound request
      let targetUrl: string;
      try {
        targetUrl = openTargetUrl(subscription.targetUrl);
      } catch {
        logger.error("Failed to open subscription target for test delivery", {
          subscriptionId: params.id,
        });
        return status(500, {
          success: false,
          error: "Subscription target could not be read",
        });
      }

      const testPayload = {
        type: "vortex.subscription.test",
        source: "omni.vortex",
        data: {
          subscriptionId: subscription.id,
          subscriptionName: subscription.name,
          timestamp: new Date().toISOString(),
          message: "Test delivery from Vortex",
        },
      };

      const payload =
        subscription.payloadMode === "envelope"
          ? testPayload
          : testPayload.data;

      const payloadStr = JSON.stringify(payload);
      const encoder = new TextEncoder();
      const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(subscription.hmacSecret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const signature = await crypto.subtle.sign(
        "HMAC",
        key,
        encoder.encode(payloadStr),
      );
      const hex = Array.from(new Uint8Array(signature))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

      try {
        // Outbound guard: the stored target is re-vetted on every test (DNS
        // can change after creation), pinned, and redirects are re-vetted
        const response = await guardedFetch(
          targetUrl,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              [subscription.signatureHeader]: hex,
              "X-Vortex-Event-Type": "vortex.subscription.test",
              "X-Vortex-Delivery-Id": `test-${crypto.randomUUID()}`,
            },
            body: payloadStr,
            signal: AbortSignal.timeout(10000),
          },
          { organizationId: subscription.organizationId },
        );

        // Record usage to Aether (fire-and-forget)
        void recordUsage(
          "organization",
          organizationId,
          "subscription_tests",
          1,
        );

        return {
          success: response.ok,
          httpStatus: response.status,
          message: response.ok
            ? "Test delivery successful"
            : `Target returned ${response.status}`,
        };
      } catch (err) {
        logger.warn("Test delivery failed", {
          subscriptionId: params.id,
          error: describeError(err),
        });

        return status(502, {
          success: false,
          error: err instanceof Error ? err.message : "Delivery failed",
        });
      }
    },
    {
      params: t.Object({ id: t.String() }),
    },
  );

export default subscriptionRoutes;
