/**
 * IDP (Identity Provider) webhook handler.
 *
 * Receives organization lifecycle events from the IDP (Gatekeeper) and keeps
 * Vortex's own copy of memberships (`user_organization`) and per-workflow
 * grants in line with them. Workspace role tuples in the shared Warden
 * (`user:<id>#<role>@organization:<id>`) are Gatekeeper's: it grants and
 * revokes them on every membership change and reconciles them every 15
 * minutes, so nothing here writes or deletes one. When Vortex wrote them too,
 * a late, replayed, or out-of-order event rewrote access Gatekeeper had since
 * changed, for every product reading the shared store.
 *
 * A deleted account (`user.deleted`) loses everything Vortex keeps for it
 * (see `MembershipStore.deleteAccountData`), and is recorded so a token still
 * valid afterwards cannot create it again
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { Elysia, t } from "elysia";

import { IDP_WEBHOOK_SECRET, PLATFORM_ORG_ID } from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import { userOrganizationTable } from "lib/db/schema";
import { createMembershipStore } from "lib/idp/membershipStore";
import logger from "lib/logger";

import type { MembershipStore } from "lib/idp/membershipStore";

/**
 * What a failure was, for the log: its class and Postgres error code only. A
 * failed query's message carries the query's params (emails, names), so it is
 * never logged
 */
const errorFields = (err: unknown) => {
  const cause = err instanceof Error ? err.cause : undefined;
  return {
    errorName: err instanceof Error ? err.name : typeof err,
    errorCode:
      cause && typeof cause === "object" && "code" in cause
        ? String(cause.code)
        : undefined,
  };
};

/**
 * Best-effort publish to Iggy so IDP webhook events are available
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
      ...errorFields(err),
    });
  }
}

interface OrganizationCreatedPayload {
  eventType: "organization.created";
  organizationId: string;
  creatorUserId: string;
  timestamp: string;
}

interface OrganizationDeletedPayload {
  eventType: "organization.deleted";
  organizationId: string;
  deletedAt: string;
  timestamp: string;
}

interface OrganizationUpdatedPayload {
  eventType: "organization.updated";
  organizationId: string;
  name: string;
  slug: string;
  logo?: string | null;
  timestamp: string;
}

interface MemberAddedPayload {
  eventType: "member.added";
  organizationId: string;
  userId: string;
  role: "owner" | "admin" | "member";
  timestamp: string;
}

interface MemberRemovedPayload {
  eventType: "member.removed";
  organizationId: string;
  userId: string;
  timestamp: string;
}

interface MemberRoleChangedPayload {
  eventType: "member.role_changed";
  organizationId: string;
  userId: string;
  oldRole: "owner" | "admin" | "member";
  newRole: "owner" | "admin" | "member";
  timestamp: string;
}

interface UserDeletedPayload {
  eventType: "user.deleted";
  userId: string;
  deletedAt?: string;
  timestamp: string;
}

type IdpWebhookPayload =
  | UserDeletedPayload
  | OrganizationCreatedPayload
  | OrganizationDeletedPayload
  | OrganizationUpdatedPayload
  | MemberAddedPayload
  | MemberRemovedPayload
  | MemberRoleChangedPayload;

/** Gatekeeper user ids are UUIDs, as is the column they are stored in */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Workspace ids Gatekeeper issues; anything else is refused before any delete */
const ORGANIZATION_ID = /^[A-Za-z0-9_-]{1,128}$/;

const isUserId = (value: unknown) =>
  typeof value === "string" && UUID.test(value);
const isOrganizationId = (value: unknown) =>
  typeof value === "string" && ORGANIZATION_ID.test(value);

/**
 * The id a known event is missing or carries malformed, if any. A signed event
 * without one is refused (400, so it dead-letters) rather than acknowledged
 * with nothing done
 */
const invalidEventId = (body: unknown): "userId" | "organizationId" | null => {
  const event: Record<string, unknown> =
    body && typeof body === "object" ? { ...body } : {};
  switch (event.eventType) {
    case "user.deleted":
      return isUserId(event.userId) ? null : "userId";
    case "organization.created":
    case "organization.deleted":
    case "organization.updated":
      return isOrganizationId(event.organizationId) ? null : "organizationId";
    case "member.added":
    case "member.removed":
    case "member.role_changed":
      if (!isOrganizationId(event.organizationId)) return "organizationId";
      return isUserId(event.userId) ? null : "userId";
    default:
      return null;
  }
};

/**
 * Verify HMAC-SHA256 signature from IDP.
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

interface IdpWebhookOptions {
  /** The secret deliveries are signed with (unset refuses every delivery) */
  secret?: string;
  /** Membership store the handlers write through, for tests */
  store?: MembershipStore;
  /** The platform workspace, which no event deletes (defaults to PLATFORM_ORG_ID) */
  platformOrgId?: string;
}

/**
 * IDP webhook receiver.
 * Receives organization, membership, and account lifecycle events from the
 * identity provider.
 */
export const createIdpWebhook = (options: IdpWebhookOptions = {}) => {
  const deps = options.store ? { store: options.store } : undefined;

  return new Elysia().post(
    "/idp",
    async ({ body: raw, headers, set }) => {
      const signature = headers["x-idp-signature"];
      const eventType = headers["x-idp-event"];

      try {
        // The signature covers the raw bytes, so the route takes its body as
        // text (`parse: "text"`): a global hook that reads `body` makes Elysia
        // parse JSON before this runs, after which `request.text()` fails
        const rawBody = typeof raw === "string" ? raw : "";
        const secret =
          "secret" in options ? options.secret : IDP_WEBHOOK_SECRET;

        // Fail closed: without a configured secret the caller cannot be
        // authenticated, so reject rather than process an unverified webhook
        if (!secret) {
          logger.warn(
            "IDP_WEBHOOK_SECRET not set, rejecting unverifiable webhook",
          );
          set.status = 503;
          return { error: "Webhook secret not configured" };
        }

        if (!signature) {
          set.status = 401;
          return { error: "Missing signature" };
        }

        if (!verifySignature(rawBody, signature, secret)) {
          set.status = 401;
          return { error: "Invalid signature" };
        }

        let body: IdpWebhookPayload;
        try {
          body = JSON.parse(rawBody) as IdpWebhookPayload;
        } catch {
          set.status = 400;
          return { error: "Invalid body" };
        }

        const invalidId = invalidEventId(body);
        if (invalidId) {
          set.status = 400;
          return { error: `Invalid ${invalidId}` };
        }

        const persist = () =>
          publishEventBestEffort({
            type: "idp.event",
            source: "idp",
            // A deleted workspace's id would bring its event log and topic back
            organizationId:
              "organizationId" in body &&
              body.eventType !== "organization.deleted"
                ? body.organizationId
                : "system",
            subject: body.eventType,
            data: body as unknown as Record<string, unknown>,
          });

        // An account's deletion is recorded before anything else, so a slow
        // event store cannot leave time for its user to be created again
        if (body.eventType !== "user.deleted") await persist();

        switch (body.eventType) {
          case "user.deleted":
            await handleUserDeleted(body, deps);
            await persist();
            break;
          case "organization.created":
            // Gatekeeper grants the creator; Vortex keeps nothing for a new
            // workspace until a member signs in
            break;
          case "organization.deleted":
            // The platform workspace holds every product's subscriptions and
            // schemas, so no event deletes it
            if (
              (options.platformOrgId ?? PLATFORM_ORG_ID) === body.organizationId
            ) {
              logger.error("Refusing to delete the platform workspace's data", {
                organizationId: body.organizationId,
              });
              set.status = 400;
              return { error: "Invalid organizationId" };
            }
            await handleOrganizationDeleted(body, deps);
            break;
          case "organization.updated":
            await handleOrganizationUpdated(body, deps);
            break;
          case "member.added":
            await handleMemberAdded(body);
            break;
          case "member.removed":
            await handleMemberRemoved(body, deps);
            break;
          case "member.role_changed":
            await handleMemberRoleChanged(body, deps);
            break;
          default:
            logger.warn("Unknown IDP event type", { eventType });
        }

        set.status = 200;
        return { received: true };
      } catch (err) {
        logger.error("Error processing IDP webhook", {
          ...errorFields(err),
        });
        set.status = 500;
        return { error: "Internal Server Error" };
      }
    },
    {
      parse: "text",
      headers: t.Object({
        "x-idp-signature": t.Optional(t.String()),
        "x-idp-event": t.Optional(t.String()),
      }),
    },
  );
};

const idpWebhook = createIdpWebhook();

/**
 * Collaborators for the membership handlers. Each defaults to the real
 * implementation; tests inject fakes to drive a handler without a database
 */
export interface IdpWebhookDeps {
  store: MembershipStore;
}

const defaultDeps = (): IdpWebhookDeps => ({
  store: createMembershipStore(),
});

/**
 * Handle user deleted event.
 * Deletes what Vortex keeps for the account itself, never a workspace's data
 * (see `MembershipStore.deleteAccountData`). Gatekeeper redelivers the event, and a
 * second delivery finds no account and changes nothing
 */
export async function handleUserDeleted(
  payload: UserDeletedPayload,
  deps: IdpWebhookDeps = defaultDeps(),
): Promise<void> {
  const { userId: idpUserId } = payload;

  try {
    const deleted = await deps.store.deleteAccountData(idpUserId);

    logger.info(
      deleted
        ? "Deleted the account's Vortex data"
        : "No Vortex data kept for the deleted account",
    );
  } catch (err) {
    logger.error(
      "Failed to delete the account's Vortex data",
      errorFields(err),
    );
    throw err;
  }
}

/**
 * Handle organization deleted event.
 * Cleans up everything Vortex keeps for the organization. Its members' role
 * tuples are Gatekeeper's to revoke (see the module doc). This is the only
 * path that deletes a workspace's data, a personal workspace's included
 * (Gatekeeper sends this event for it when its owner deletes their account).
 * Deletes only, so a redelivery, or the owner's `user.deleted` landing before
 * or after it, changes nothing more
 */
export async function handleOrganizationDeleted(
  payload: OrganizationDeletedPayload,
  deps: IdpWebhookDeps = defaultDeps(),
): Promise<void> {
  const { organizationId } = payload;

  try {
    await deps.store.deleteOrganizationData(organizationId);
  } catch (err) {
    logger.error("Failed to clean up organization data", {
      organizationId,
      ...errorFields(err),
    });
    throw err;
  }
}

/**
 * Handle organization updated event.
 * Reconciles the cached org identity (name, slug) on every membership row for
 * the org. Gatekeeper owns org identity and these are snapshots, so a rename
 * would otherwise leave them stale (slug was only ever stub-filled with the org
 * id and name left null until this event). A rename confirms no membership, so
 * when each was last confirmed (`syncedAt`) is left as it is
 */
export async function handleOrganizationUpdated(
  payload: OrganizationUpdatedPayload,
  deps: IdpWebhookDeps = defaultDeps(),
): Promise<void> {
  const { organizationId, name, slug } = payload;

  try {
    const rows = await deps.store.renameOrganization(organizationId, {
      name,
      slug,
    });

    logger.info("Reconciled cached org identity from IDP", {
      organizationId,
      rows,
    });
  } catch (err) {
    logger.error("Failed to reconcile cached org identity", {
      organizationId,
      ...errorFields(err),
    });
    throw err;
  }
}

/**
 * Handle member added event.
 * Syncs organization membership from IDP.
 *
 * Note: The userId in the webhook payload is the Gatekeeper (IDP) user ID.
 * We need to look up the corresponding Vortex user by their identityProviderId.
 */
async function handleMemberAdded(payload: MemberAddedPayload): Promise<void> {
  const { organizationId, userId: idpUserId, role } = payload;

  try {
    // Look up the Vortex user by their IDP user ID
    const vortexUser = await dbPool.query.userTable.findFirst({
      where: (table, { eq }) => eq(table.identityProviderId, idpUserId),
    });

    if (!vortexUser) {
      // User hasn't logged in to Vortex yet - skip sync
      // Their membership will be synced when they authenticate
      logger.warn(
        "User not found in Vortex, skipping member sync (will sync on next login)",
        {
          idpUserId,
        },
      );
      return;
    }

    await dbPool
      .insert(userOrganizationTable)
      .values({
        userId: vortexUser.id,
        organizationId,
        slug: organizationId, // Will be updated on next sync
        role,
      })
      .onConflictDoUpdate({
        target: [
          userOrganizationTable.userId,
          userOrganizationTable.organizationId,
        ],
        set: {
          role,
          syncedAt: new Date().toISOString(),
        },
      });
  } catch (err) {
    logger.error("Failed to add member to organization", {
      idpUserId,
      organizationId,
      ...errorFields(err),
    });
    throw err;
  }
}

/**
 * When an event happened, from its `timestamp` (the CloudEvent time), or
 * undefined when it carries none that parses
 */
const eventTime = (timestamp: unknown): Date | undefined => {
  if (typeof timestamp !== "string" || !timestamp) return undefined;
  const at = new Date(timestamp);
  return Number.isNaN(at.getTime()) ? undefined : at;
};

/**
 * Handle member removed event.
 * Removes the membership in that organization only (the user keeps their other
 * memberships), with their per-workflow grants there. Their role tuples are
 * Gatekeeper's to revoke (see the module doc).
 *
 * A removal older than the membership vortex holds changes nothing: a
 * membership synced after the event (the user signed in, or rejoined and was
 * synced, since) was re-confirmed by Gatekeeper after the removal, so a late
 * or redelivered event must not undo it. The event's `timestamp` is when the
 * membership ended (Gatekeeper's `removedAt`), not when it was delivered. An
 * event without a usable timestamp removes whatever is there.
 */
export async function handleMemberRemoved(
  payload: MemberRemovedPayload,
  deps: IdpWebhookDeps = defaultDeps(),
): Promise<void> {
  const { organizationId, userId: idpUserId } = payload;

  try {
    const vortexUserId = await deps.store.findUserIdByIdpId(idpUserId);

    if (!vortexUserId) {
      logger.info("User not found in Vortex, nothing to remove", {
        idpUserId,
      });
      return;
    }

    const outcome = await deps.store.removeMembership(
      vortexUserId,
      organizationId,
      { syncedBefore: eventTime(payload.timestamp) },
    );

    if (outcome === "kept-newer") {
      logger.info(
        "Membership re-confirmed after the removal event, keeping it",
        { idpUserId, organizationId, eventTimestamp: payload.timestamp },
      );
    }
  } catch (err) {
    logger.error("Failed to remove member from organization", {
      idpUserId,
      organizationId,
      ...errorFields(err),
    });
    throw err;
  }
}

/**
 * Handle member role changed event.
 * Updates the role in that organization only: the event names one
 * organization, and the user's role in their other organizations is unrelated.
 * The role tuples are Gatekeeper's (see the module doc).
 *
 * A promotion to owner changes only that member: a workspace can have several
 * owners (a collaborator made a co-owner keeps the workspace's own owner), and
 * Gatekeeper announces any demotion as its own role change, so nothing here
 * takes the owner role from anyone else.
 *
 * Events apply in the order they happened: the membership is stamped with the
 * event's time, and an event older than the membership vortex holds (a later
 * role change, or a sign-in, already synced it) changes nothing.
 */
export async function handleMemberRoleChanged(
  payload: MemberRoleChangedPayload,
  deps: IdpWebhookDeps = defaultDeps(),
): Promise<void> {
  const { organizationId, userId: idpUserId, newRole } = payload;

  try {
    const vortexUserId = await deps.store.findUserIdByIdpId(idpUserId);

    if (!vortexUserId) {
      logger.warn(
        "User not found in Vortex, skipping role update (will sync on next login)",
        {
          idpUserId,
        },
      );
      return;
    }

    const outcome = await deps.store.setRole(
      vortexUserId,
      organizationId,
      newRole,
      { at: eventTime(payload.timestamp) },
    );

    if (outcome === "kept-newer") {
      logger.info("Membership synced after the role change event, keeping it", {
        idpUserId,
        organizationId,
        eventTimestamp: payload.timestamp,
      });
    }
  } catch (err) {
    logger.error("Failed to update member role in organization", {
      idpUserId,
      organizationId,
      ...errorFields(err),
    });
    throw err;
  }
}

export default idpWebhook;
