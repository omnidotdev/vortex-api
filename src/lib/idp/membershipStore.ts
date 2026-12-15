/**
 * Vortex's mirror of Gatekeeper organization memberships, as the IDP webhook
 * handlers read and write it.
 *
 * Every write names one (user, organization) pair: a membership event concerns
 * one organization, so it must never touch the user's other memberships.
 * Handlers take this as a seam so tests can drive them without a database.
 */

import { and, eq, inArray, lt, sql } from "drizzle-orm";

import { dbPool } from "lib/db/db";
import {
  integrationTable,
  mcpServerTable,
  membershipRemovalTable,
  pluginTable,
  userOrganizationTable,
  userTable,
  workflowPermissionTable,
  workflowTable,
} from "lib/db/schema";

import type { MemberRole } from "lib/db/schema/userOrganization.table";

/**
 * What a removal or role change did: applied it, kept a membership synced
 * after the event (re-confirmed since), or found no membership
 */
type MembershipOutcome = "applied" | "kept-newer" | "absent";

export interface MembershipStore {
  /** Local vortex user id for a Gatekeeper (IDP) user id */
  findUserIdByIdpId(idpUserId: string): Promise<string | null>;
  /**
   * Set the user's role in one organization, stamping the membership synced at
   * `at` (the event's time). With `at`, a membership synced at or after it is
   * kept as is: it already reflects a later state than the event
   */
  setRole(
    userId: string,
    organizationId: string,
    role: MemberRole,
    options?: { at?: Date },
  ): Promise<MembershipOutcome>;
  /**
   * Drop the user's membership and per-workflow grants in one organization.
   * With `syncedBefore`, a membership synced at or after it is kept, grants
   * included: a sign-in or a later event re-confirmed it after the removal
   */
  removeMembership(
    userId: string,
    organizationId: string,
    options?: { syncedBefore?: Date },
  ): Promise<MembershipOutcome>;
  /**
   * Refresh the organization's cached name and slug on its memberships,
   * leaving when each was confirmed as is. Answers how many it touched
   */
  renameOrganization(
    organizationId: string,
    identity: { name?: string | null; slug: string },
  ): Promise<number>;
  /** Delete everything vortex keeps for the organization */
  deleteOrganizationData(organizationId: string): Promise<void>;
}

type Db = Pick<
  typeof dbPool,
  "query" | "select" | "update" | "delete" | "insert"
>;

/**
 * How long a removal record is kept: far longer than any claims are cached
 * (seconds, a minute or so through an identity provider outage), after which
 * no claims checked before the removal can still be written back
 */
const REMOVAL_RECORD_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Drizzle-backed membership store.
 */
export const createMembershipStore = (db: Db = dbPool): MembershipStore => ({
  findUserIdByIdpId: async (idpUserId) => {
    const user = await db.query.userTable.findFirst({
      where: eq(userTable.identityProviderId, idpUserId),
      columns: { id: true },
    });
    return user?.id ?? null;
  },

  setRole: async (userId, organizationId, role, { at } = {}) => {
    const membership = and(
      eq(userOrganizationTable.userId, userId),
      eq(userOrganizationTable.organizationId, organizationId),
    );

    // One statement, so a sync landing meanwhile is either seen or kept
    const updated = await db
      .update(userOrganizationTable)
      .set({ role, syncedAt: (at ?? new Date()).toISOString() })
      .where(
        and(
          membership,
          at ? lt(userOrganizationTable.syncedAt, at.toISOString()) : undefined,
        ),
      )
      .returning({ id: userOrganizationTable.id });

    if (updated.length > 0) return "applied";
    if (!at) return "absent";

    const kept = await db.query.userOrganizationTable.findFirst({
      where: membership,
      columns: { id: true },
    });
    return kept ? "kept-newer" : "absent";
  },

  removeMembership: async (userId, organizationId, { syncedBefore } = {}) => {
    const membership = and(
      eq(userOrganizationTable.userId, userId),
      eq(userOrganizationTable.organizationId, organizationId),
    );

    // One statement, so a sync landing meanwhile is either seen or kept
    const removed = await db
      .delete(userOrganizationTable)
      .where(
        and(
          membership,
          syncedBefore
            ? lt(userOrganizationTable.syncedAt, syncedBefore.toISOString())
            : undefined,
        ),
      )
      .returning({ id: userOrganizationTable.id });

    if (removed.length === 0 && syncedBefore) {
      const kept = await db.query.userOrganizationTable.findFirst({
        where: membership,
        columns: { id: true },
      });
      if (kept) return "kept-newer";
    }

    // Claims checked before the removal can still be written back (they are
    // cached), and the deleted row leaves nothing to order them against
    const removedAt = (syncedBefore ?? new Date()).toISOString();
    await db
      .insert(membershipRemovalTable)
      .values({ userId, organizationId, removedAt })
      .onConflictDoUpdate({
        target: [
          membershipRemovalTable.userId,
          membershipRemovalTable.organizationId,
        ],
        // the later removal wins, so a redelivered older one changes nothing
        set: {
          removedAt: sql`greatest(${membershipRemovalTable.removedAt}, excluded.removed_at)`,
        },
      });
    await db
      .delete(membershipRemovalTable)
      .where(
        lt(
          membershipRemovalTable.removedAt,
          new Date(Date.now() - REMOVAL_RECORD_TTL_MS).toISOString(),
        ),
      );

    // A per-workflow grant only meant something while the user was a member
    await db
      .delete(workflowPermissionTable)
      .where(
        and(
          eq(workflowPermissionTable.userId, userId),
          inArray(
            workflowPermissionTable.workflowId,
            db
              .select({ id: workflowTable.id })
              .from(workflowTable)
              .where(eq(workflowTable.organizationId, organizationId)),
          ),
        ),
      );

    return removed.length > 0 ? "applied" : "absent";
  },

  renameOrganization: async (organizationId, { name, slug }) => {
    const rows = await db
      .update(userOrganizationTable)
      .set({ name, slug, updatedAt: new Date().toISOString() })
      .where(eq(userOrganizationTable.organizationId, organizationId))
      .returning({ id: userOrganizationTable.id });
    return rows.length;
  },

  deleteOrganizationData: async (organizationId) => {
    // Workflow deletes cascade to runs, step logs, and per-workflow grants
    await db
      .delete(workflowTable)
      .where(eq(workflowTable.organizationId, organizationId));
    await db
      .delete(integrationTable)
      .where(eq(integrationTable.organizationId, organizationId));
    await db
      .delete(pluginTable)
      .where(eq(pluginTable.organizationId, organizationId));
    await db
      .delete(mcpServerTable)
      .where(eq(mcpServerTable.organizationId, organizationId));
    await db
      .delete(userOrganizationTable)
      .where(eq(userOrganizationTable.organizationId, organizationId));
  },
});
