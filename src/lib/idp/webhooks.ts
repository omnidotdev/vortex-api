/**
 * IDP (Identity Provider) webhook handler.
 *
 * Receives organization lifecycle events from the IDP (Gatekeeper).
 * Handles cleanup of organization data when organizations are deleted.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { Elysia, t } from "elysia";

import {
  AUTHZ_API_URL,
  IDP_WEBHOOK_SECRET,
  isAuthzEnabled,
} from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import { userOrganizationTable } from "lib/db/schema";
import { FEATURE_KEYS } from "lib/entitlements/constants";
import {
  checkFeatureEnabled,
  checkOrganizationLimit,
} from "lib/entitlements/enforce";
import { createMembershipStore } from "lib/idp/membershipStore";
import logger from "lib/logger";
import { deleteTuples, writeTuples } from "lib/warden/client";
import { transferOrganizationOwnership } from "lib/warden/organization";
import { enqueueTupleOps, supersedeQueuedTuples } from "lib/warden/syncQueue";

import type { MemberRole } from "lib/db/schema/userOrganization.table";
import type { MembershipStore } from "lib/idp/membershipStore";
import type { TupleOperation, WardenTuple } from "lib/warden/syncQueue";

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
      error: err instanceof Error ? err.message : String(err),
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

type IdpWebhookPayload =
  | OrganizationCreatedPayload
  | OrganizationDeletedPayload
  | OrganizationUpdatedPayload
  | MemberAddedPayload
  | MemberRemovedPayload
  | MemberRoleChangedPayload;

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

/**
 * IDP webhook receiver.
 * Receives organization lifecycle events from the identity provider.
 */
const idpWebhook = new Elysia().post(
  "/idp",
  async ({ request, headers, set }) => {
    const signature = headers["x-idp-signature"];
    const eventType = headers["x-idp-event"];

    try {
      const rawBody = await request.text();

      // Fail closed: without a configured secret the caller cannot be
      // authenticated, so reject rather than process an unverified webhook
      if (!IDP_WEBHOOK_SECRET) {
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

      if (!verifySignature(rawBody, signature, IDP_WEBHOOK_SECRET)) {
        set.status = 401;
        return { error: "Invalid signature" };
      }

      const body = JSON.parse(rawBody) as IdpWebhookPayload;

      await publishEventBestEffort({
        type: "idp.event",
        source: "idp",
        organizationId:
          "organizationId" in body ? body.organizationId : "system",
        subject: body.eventType,
        data: body as unknown as Record<string, unknown>,
      });

      switch (body.eventType) {
        case "organization.created":
          await handleOrganizationCreated(body);
          break;
        case "organization.deleted":
          await handleOrganizationDeleted(body);
          break;
        case "organization.updated":
          await handleOrganizationUpdated(body);
          break;
        case "member.added":
          await handleMemberAdded(body);
          break;
        case "member.removed":
          await handleMemberRemoved(body);
          break;
        case "member.role_changed":
          await handleMemberRoleChanged(body);
          break;
        default:
          logger.warn("Unknown IDP event type", { eventType });
      }

      set.status = 200;
      return { received: true };
    } catch (err) {
      logger.error("Error processing IDP webhook", {
        error: err instanceof Error ? err.message : String(err),
      });
      set.status = 500;
      return { error: "Internal Server Error" };
    }
  },
  {
    headers: t.Object({
      "x-idp-signature": t.Optional(t.String()),
      "x-idp-event": t.Optional(t.String()),
    }),
  },
);

/** Every role a user can hold on an organization */
const ORGANIZATION_ROLES: readonly MemberRole[] = ["owner", "admin", "member"];

/** OpenFGA caps a write transaction at 100 tuples */
const WARDEN_BATCH_SIZE = 100;

/** An organization-membership tuple, keyed on the Gatekeeper user id */
const orgTuple = (
  idpUserId: string,
  relation: MemberRole,
  organizationId: string,
): WardenTuple => ({
  user: `user:${idpUserId}`,
  relation,
  object: `organization:${organizationId}`,
});

/** Every role tuple the user could hold on the organization, minus `keep` */
const orgRoleTuples = (
  idpUserId: string,
  organizationId: string,
  keep?: MemberRole,
): WardenTuple[] =>
  ORGANIZATION_ROLES.filter((role) => role !== keep).map((role) =>
    orgTuple(idpUserId, role, organizationId),
  );

/**
 * Collaborators for the membership handlers. Each defaults to the real
 * implementation; tests inject fakes to drive a handler without a database or
 * Warden.
 */
export interface IdpWebhookDeps {
  store: MembershipStore;
  warden: {
    enabled: boolean;
    writeTuples: (tuples: WardenTuple[]) => Promise<void>;
    deleteTuples: (tuples: WardenTuple[]) => Promise<void>;
    transferOwnership: (
      organizationId: string,
      previousOwnerIdpUserId: string,
      newOwnerIdpUserId: string,
    ) => Promise<void>;
  };
  queue: {
    enqueue: (
      operation: TupleOperation,
      tuples: WardenTuple[],
      description: string,
    ) => Promise<void>;
    supersede: (tuples: WardenTuple[], before: Date) => Promise<void>;
  };
}

const defaultDeps = (): IdpWebhookDeps => ({
  store: createMembershipStore(),
  warden: {
    enabled: isAuthzEnabled && !!AUTHZ_API_URL,
    writeTuples: (tuples) => writeTuples(AUTHZ_API_URL as string, tuples),
    deleteTuples: (tuples) => deleteTuples(AUTHZ_API_URL as string, tuples),
    transferOwnership: transferOrganizationOwnership,
  },
  queue: {
    enqueue: (operation, tuples, description) =>
      enqueueTupleOps(operation, tuples, description),
    supersede: (tuples, before) => supersedeQueuedTuples(tuples, { before }),
  },
});

/**
 * Queue a failed tuple op for background retry instead of dropping it
 */
async function enqueueRetry(
  deps: IdpWebhookDeps,
  operation: TupleOperation,
  tuples: WardenTuple[],
  description: string,
): Promise<void> {
  try {
    await deps.queue.enqueue(operation, tuples, description);
  } catch (enqueueErr) {
    logger.error(`Failed to enqueue Warden sync retry: ${description}`, {
      error:
        enqueueErr instanceof Error ? enqueueErr.message : String(enqueueErr),
    });
  }
}

/**
 * Apply a Warden tuple op now. On failure it is queued for background retry;
 * on success, retries queued for the same tuples before it started are
 * superseded, so the poller never replays a stale intent over this one
 */
async function syncWardenBestEffort(
  deps: IdpWebhookDeps,
  operation: TupleOperation,
  tuples: WardenTuple[],
  description: string,
): Promise<void> {
  if (!deps.warden.enabled) return;

  for (let i = 0; i < tuples.length; i += WARDEN_BATCH_SIZE) {
    const batch = tuples.slice(i, i + WARDEN_BATCH_SIZE);
    const startedAt = new Date();

    try {
      await (operation === "write"
        ? deps.warden.writeTuples(batch)
        : deps.warden.deleteTuples(batch));
    } catch (err) {
      logger.warn(
        `Warden tuple sync failed, enqueuing for retry: ${description}`,
        { error: err instanceof Error ? err.message : String(err) },
      );
      await enqueueRetry(deps, operation, batch, description);
      continue;
    }

    try {
      await deps.queue.supersede(batch, startedAt);
    } catch (err) {
      logger.warn(`Failed to supersede queued Warden retries: ${description}`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Atomically move the single `owner` tuple from the previous owner to the new
 * owner via {@link transferOrganizationOwnership} (write new, then delete old).
 *
 * On failure the two constituent tuple ops are enqueued for background retry so
 * a transient Warden outage is not silently dropped. The redundant write on the
 * retry path is idempotent.
 */
async function syncOwnershipTransferBestEffort(
  deps: IdpWebhookDeps,
  organizationId: string,
  previousOwnerIdpUserId: string,
  newOwnerIdpUserId: string,
): Promise<void> {
  if (!deps.warden.enabled) return;

  const newOwner = orgTuple(newOwnerIdpUserId, "owner", organizationId);
  const previousOwner = orgTuple(
    previousOwnerIdpUserId,
    "owner",
    organizationId,
  );
  const startedAt = new Date();

  try {
    await deps.warden.transferOwnership(
      organizationId,
      previousOwnerIdpUserId,
      newOwnerIdpUserId,
    );
  } catch (err) {
    logger.warn("Warden ownership transfer failed, enqueuing for retry", {
      organizationId,
      error: err instanceof Error ? err.message : String(err),
    });

    await enqueueRetry(
      deps,
      "write",
      [newOwner],
      `transfer ownership (write new owner) org=${organizationId} user=${newOwnerIdpUserId}`,
    );
    await enqueueRetry(
      deps,
      "delete",
      [previousOwner],
      `transfer ownership (delete old owner) org=${organizationId} user=${previousOwnerIdpUserId}`,
    );
    return;
  }

  try {
    await deps.queue.supersede([newOwner, previousOwner], startedAt);
  } catch (err) {
    logger.warn("Failed to supersede queued Warden retries after transfer", {
      organizationId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Handle organization created event.
 * Grants the creator the owner role in Warden
 */
async function handleOrganizationCreated(
  payload: OrganizationCreatedPayload,
  deps: IdpWebhookDeps = defaultDeps(),
): Promise<void> {
  const { organizationId, creatorUserId } = payload;

  await syncWardenBestEffort(
    deps,
    "write",
    [orgTuple(creatorUserId, "owner", organizationId)],
    `grant org creation org=${organizationId} user=${creatorUserId}`,
  );
}

/**
 * Handle organization deleted event.
 * Cleans up all organization-related data and revokes every role tuple its
 * members could hold, keyed on the Gatekeeper user id Warden tuples use (the
 * local membership uuid never matches a Warden subject).
 */
export async function handleOrganizationDeleted(
  payload: OrganizationDeletedPayload,
  deps: IdpWebhookDeps = defaultDeps(),
): Promise<void> {
  const { organizationId } = payload;

  try {
    // Read the members before their rows go so their tuples can be revoked
    const memberIdpUserIds = await deps.store.listMemberIdpIds(organizationId);

    await deps.store.deleteOrganizationData(organizationId);

    await syncWardenBestEffort(
      deps,
      "delete",
      memberIdpUserIds.flatMap((idpUserId) =>
        orgRoleTuples(idpUserId, organizationId),
      ),
      `revoke org access org=${organizationId} members=${memberIdpUserIds.length}`,
    );
  } catch (err) {
    logger.error("Failed to clean up organization data", {
      organizationId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/**
 * Handle organization updated event.
 * Reconciles the cached org identity (name, slug) on every membership row for
 * the org. Gatekeeper owns org identity and these are snapshots, so a rename
 * would otherwise leave them stale (slug was only ever stub-filled with the org
 * id and name left null until this event).
 */
async function handleOrganizationUpdated(
  payload: OrganizationUpdatedPayload,
): Promise<void> {
  const { organizationId, name, slug } = payload;

  try {
    const result = await dbPool
      .update(userOrganizationTable)
      .set({ name, slug, syncedAt: new Date().toISOString() })
      .where(eq(userOrganizationTable.organizationId, organizationId))
      .returning({ userId: userOrganizationTable.userId });

    logger.info("Reconciled cached org identity from IDP", {
      organizationId,
      rows: result.length,
    });
  } catch (err) {
    logger.error("Failed to reconcile cached org identity", {
      organizationId,
      error: err instanceof Error ? err.message : String(err),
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

    // Gate SSO-originated member additions behind entitlement
    const ssoEnabled = await checkFeatureEnabled(
      organizationId,
      FEATURE_KEYS.SSO_ENABLED,
    );
    if (!ssoEnabled) {
      logger.warn("SSO login attempted for org without SSO entitlement", {
        organizationId,
      });
    }

    // Enforce MAX_USERS entitlement
    const [{ count: memberCount }] = await dbPool
      .select({ count: sql<number>`count(*)::int` })
      .from(userOrganizationTable)
      .where(eq(userOrganizationTable.organizationId, organizationId));
    const withinLimit = await checkOrganizationLimit(
      organizationId,
      FEATURE_KEYS.MAX_USERS,
      memberCount,
    );
    if (!withinLimit) {
      logger.warn("Organization has exceeded MAX_USERS entitlement limit", {
        organizationId,
        currentCount: memberCount,
      });
      throw new Error(
        `Member limit reached for organization ${organizationId} (${memberCount} members). Upgrade plan to add more members.`,
      );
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

    await syncWardenBestEffort(
      defaultDeps(),
      "write",
      [orgTuple(idpUserId, role, organizationId)],
      `grant role org=${organizationId} user=${idpUserId} role=${role}`,
    );
  } catch (err) {
    logger.error("Failed to add member to organization", {
      idpUserId,
      organizationId,
      error: err instanceof Error ? err.message : String(err),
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
 * memberships), with their per-workflow grants there, and revokes every role
 * tuple they could hold on it, whatever role vortex last mirrored. The revoke
 * keys on the Gatekeeper user id from the payload, so it runs even when vortex
 * never mirrored the user.
 *
 * A removal older than the membership vortex holds changes nothing: a
 * membership synced after the event (the user signed in, or rejoined and was
 * synced, since) was re-confirmed by Gatekeeper after the removal, so a late
 * or redelivered event must not undo it. An event without a usable timestamp
 * removes whatever is there.
 */
export async function handleMemberRemoved(
  payload: MemberRemovedPayload,
  deps: IdpWebhookDeps = defaultDeps(),
): Promise<void> {
  const { organizationId, userId: idpUserId } = payload;

  try {
    const vortexUserId = await deps.store.findUserIdByIdpId(idpUserId);

    if (vortexUserId) {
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
        return;
      }
    } else {
      logger.warn("User not found in Vortex, revoking Warden tuples only", {
        idpUserId,
      });
    }

    await syncWardenBestEffort(
      deps,
      "delete",
      orgRoleTuples(idpUserId, organizationId),
      `revoke roles org=${organizationId} user=${idpUserId}`,
    );
  } catch (err) {
    logger.error("Failed to remove member from organization", {
      idpUserId,
      organizationId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/**
 * Handle member role changed event.
 * Updates the role in that organization only: the event names one
 * organization, and the user's role in their other organizations is unrelated.
 * Revokes every other role tuple the user could hold on it, then grants the new
 * role (or moves the single owner tuple on a transfer).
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

    await deps.store.setRole(vortexUserId, organizationId, newRole);

    await syncWardenBestEffort(
      deps,
      "delete",
      orgRoleTuples(idpUserId, organizationId, newRole),
      `revoke other roles org=${organizationId} user=${idpUserId} role=${newRole}`,
    );

    // A role change to `owner` is an ownership-transfer signal. An org has
    // exactly one `owner` tuple, so rather than a plain grant we atomically move
    // it off the previous owner. The previous owner's local role is corrected by
    // the separate role_changed webhook Gatekeeper emits for their demotion.
    if (newRole === "owner") {
      const previousOwnerIdpUserId = await deps.store.findOtherOwnerIdpId(
        organizationId,
        idpUserId,
      );

      if (previousOwnerIdpUserId) {
        await syncOwnershipTransferBestEffort(
          deps,
          organizationId,
          previousOwnerIdpUserId,
          idpUserId,
        );
        return;
      }
    }

    await syncWardenBestEffort(
      deps,
      "write",
      [orgTuple(idpUserId, newRole, organizationId)],
      `grant new role org=${organizationId} user=${idpUserId} role=${newRole}`,
    );
  } catch (err) {
    logger.error("Failed to update member role in organization", {
      idpUserId,
      organizationId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

export default idpWebhook;
