import { createHmac, timingSafeEqual } from "node:crypto";

import { eq } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { BILLING_WEBHOOK_SECRET } from "lib/config/env.config";
import { dbPool as db } from "lib/db/db";
import { userOrganizationTable } from "lib/db/schema";
import logger from "lib/logger";
import { logSafeError } from "lib/logging/logSafeError";
import { invalidateEntitlements } from "./enforce";

import type { EntitlementChangeTarget } from "./resolve";

/**
 * Best-effort publish to Iggy so entitlement webhook events are available
 * for replay/audit even when the streaming layer is temporarily unavailable.
 */
async function publishEventBestEffort(params: {
  type: string;
  source: string;
  organizationId: string;
  data: Record<string, unknown>;
  subject?: string;
}): Promise<void> {
  try {
    const { eventsClient } = await import("server");
    if (!eventsClient) return;

    await eventsClient.publish(params);
  } catch (err) {
    logger.warn("Failed to persist webhook event to Iggy", {
      type: params.type,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Vortex app ID for entitlements */
const APP_ID = "vortex";

/** Entitlement events that change a workspace's limits */
const ENTITLEMENT_EVENT_TYPES = new Set([
  "entitlement.created",
  "entitlement.updated",
  "entitlement.deleted",
]);

/** An entitlement change, reduced to what cache invalidation needs */
interface EntitlementChange extends EntitlementChangeTarget {
  eventType: string;
  productId?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/**
 * Read an entitlement change from a Vortex delivery. Accepts the CloudEvent
 * envelope (`type: "aether.entitlement.*"`, ids under `data`) and the flat
 * shape a subscription transform produces (`eventType`, `billingAccountId`,
 * `entityType`/`entityId`, `productId`). Vortex bills workspaces only, so a
 * user entity names nothing to drop.
 * @returns The change, or null when the payload names no billing account or
 * workspace to invalidate.
 */
const parseEntitlementChange = (body: unknown): EntitlementChange | null => {
  if (!isRecord(body)) return null;

  const isEnvelope = isRecord(body.data) && nonEmptyString(body.type);
  const data = isEnvelope ? (body.data as Record<string, unknown>) : body;

  // The subscription only carries `aether.entitlement.*`, and a transform run
  // on the bare event data has no type to copy, so an untyped delivery is
  // still an entitlement change
  const eventType =
    nonEmptyString(body.eventType) ??
    nonEmptyString(body.type)?.replace(/^aether\./, "") ??
    "entitlement.updated";

  const entityType = nonEmptyString(data.entityType);
  const entityId = nonEmptyString(data.entityId);

  // Only the event's own data names the customer workspace: the envelope
  // `organizationid` is the platform org that emitted it
  const organizationId =
    nonEmptyString(data.organizationId) ??
    (entityType === "organization" ? entityId : undefined);

  const billingAccountId =
    nonEmptyString(data.billingAccountId) ??
    (entityType === "billingAccount" ? entityId : undefined);

  if (!billingAccountId && !organizationId) return null;

  return {
    eventType,
    productId: nonEmptyString(data.productId) ?? nonEmptyString(data.appId),
    organizationId,
    billingAccountId,
  };
};

/**
 * Record the billing account on each dropped workspace's membership rows.
 * Best-effort: a failed write leaves the webhook successful
 */
const syncBillingAccount = async (
  billingAccountId: string,
  organizationIds: string[],
): Promise<void> => {
  for (const organizationId of organizationIds) {
    try {
      await db
        .update(userOrganizationTable)
        .set({ billingAccountId })
        .where(eq(userOrganizationTable.organizationId, organizationId));
    } catch (err) {
      logger.warn("Failed to sync billingAccountId to organization", {
        organizationId,
        billingAccountId,
        error: logSafeError(err),
      });
    }
  }
};

/**
 * Verify HMAC-SHA256 signature from the entitlements service.
 */
const verifySignature = (
  payload: string,
  signature: string,
  secret: string,
): boolean => {
  try {
    const expectedSignature = createHmac("sha256", secret)
      .update(payload)
      .digest("hex");

    const signatureBuffer = Buffer.from(signature, "hex");
    const expectedBuffer = Buffer.from(expectedSignature, "hex");

    if (signatureBuffer.length !== expectedBuffer.length) {
      return false;
    }

    return timingSafeEqual(signatureBuffer, expectedBuffer);
  } catch {
    return false;
  }
};

/** Collaborators of the entitlements webhook, injectable in tests */
interface EntitlementsWebhookDeps {
  invalidate?: (change: EntitlementChangeTarget) => {
    workspaces: string[];
    cleared: number;
  };
  syncBillingAccount?: (
    billingAccountId: string,
    organizationIds: string[],
  ) => Promise<void>;
  publish?: typeof publishEventBestEffort;
}

/**
 * Entitlements webhook receiver.
 * Receives entitlement change events from the billing service (Aether), as
 * delivered by Vortex.
 *
 * This handler:
 * 1. Verifies HMAC-SHA256 signature
 * 2. Drops the cached entitlements of the workspaces whose Vortex entitlements
 *    changed, so their next limit check sees the new plan
 * 3. Syncs billingAccountId to those workspaces' membership rows
 */
export const createEntitlementsWebhook = ({
  invalidate = invalidateEntitlements,
  syncBillingAccount: syncAccount = syncBillingAccount,
  publish = publishEventBestEffort,
}: EntitlementsWebhookDeps = {}) =>
  new Elysia().post(
    "/entitlements",
    async ({ request, headers, set }) => {
      const signature = headers["x-billing-signature"];

      try {
        const rawBody = await request.text();

        // Fail closed: without a configured secret the caller cannot be
        // authenticated, so reject rather than process an unverified webhook
        if (!BILLING_WEBHOOK_SECRET) {
          logger.warn(
            "BILLING_WEBHOOK_SECRET not set, rejecting unverifiable webhook",
          );
          set.status = 503;
          return { error: "Webhook secret not configured" };
        }

        if (!signature) {
          set.status = 401;
          return { error: "Missing signature" };
        }

        if (!verifySignature(rawBody, signature, BILLING_WEBHOOK_SECRET)) {
          set.status = 401;
          return { error: "Invalid signature" };
        }

        let body: unknown;

        try {
          body = JSON.parse(rawBody);
        } catch {
          set.status = 400;
          return { error: "Invalid payload" };
        }

        const change = parseEntitlementChange(body);

        if (!change) {
          logger.warn("Ignored entitlement event with no billing account");
          set.status = 200;
          return { received: true };
        }

        await publish({
          type: "entitlements.sync",
          source: "entitlements",
          organizationId: change.organizationId ?? "system",
          subject: change.organizationId
            ? `organization:${change.organizationId}`
            : `billingAccount:${change.billingAccountId}`,
          data: body as Record<string, unknown>,
        });

        if (!ENTITLEMENT_EVENT_TYPES.has(change.eventType)) {
          logger.warn("Unhandled entitlement event type", {
            eventType: change.eventType,
          });
        } else if (!change.productId || change.productId === APP_ID) {
          // Another product's entitlements leave Vortex limits untouched, so
          // only a Vortex (or unnamed) product drops the cache
          const { workspaces, cleared } = invalidate(change);

          logger.info(
            `Entitlement ${change.eventType} cleared ${cleared} cached limit entries for ${workspaces.length} workspace(s)`,
          );

          if (change.billingAccountId)
            await syncAccount(change.billingAccountId, workspaces);
        }

        set.status = 200;
        return { received: true };
      } catch (err) {
        logger.error("Error processing entitlements webhook", {
          error: err instanceof Error ? err.message : String(err),
        });
        set.status = 500;
        return { error: "Internal Server Error" };
      }
    },
    {
      headers: t.Object({
        "x-billing-signature": t.Optional(t.String()),
      }),
    },
  );

const entitlementsWebhook = createEntitlementsWebhook();

export default entitlementsWebhook;
