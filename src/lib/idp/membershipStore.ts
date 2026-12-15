/**
 * Vortex's mirror of Gatekeeper organization memberships, as the IDP webhook
 * handlers read and write it.
 *
 * Every write names one (user, organization) pair: a membership event concerns
 * one organization, so it must never touch the user's other memberships.
 * Handlers take this as a seam so tests can drive them without a database.
 */

import { and, eq, inArray, lt, ne } from "drizzle-orm";

import { dbPool } from "lib/db/db";
import {
  integrationTable,
  mcpServerTable,
  pluginTable,
  userOrganizationTable,
  userTable,
  workflowPermissionTable,
  workflowTable,
} from "lib/db/schema";

import type { MemberRole } from "lib/db/schema/userOrganization.table";

/**
 * What a removal did: dropped the membership, kept one synced after the
 * removal (re-confirmed since), or found none to drop
 */
type RemovalOutcome = "removed" | "kept-newer" | "absent";

export interface MembershipStore {
  /** Local vortex user id for a Gatekeeper (IDP) user id */
  findUserIdByIdpId(idpUserId: string): Promise<string | null>;
  /** Set the user's role in one organization */
  setRole(
    userId: string,
    organizationId: string,
    role: MemberRole,
  ): Promise<void>;
  /**
   * Drop the user's membership and per-workflow grants in one organization.
   * With `syncedBefore`, a membership synced at or after it is kept, grants
   * included: a sign-in or a later event re-confirmed it after the removal
   */
  removeMembership(
    userId: string,
    organizationId: string,
    options?: { syncedBefore?: Date },
  ): Promise<RemovalOutcome>;
  /** Gatekeeper id of an owner of the organization other than this user */
  findOtherOwnerIdpId(
    organizationId: string,
    excludeIdpUserId: string,
  ): Promise<string | null>;
  /** Gatekeeper ids of every member vortex mirrors for the organization */
  listMemberIdpIds(organizationId: string): Promise<string[]>;
  /** Delete everything vortex keeps for the organization */
  deleteOrganizationData(organizationId: string): Promise<void>;
}

type Db = Pick<typeof dbPool, "query" | "select" | "update" | "delete">;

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

  setRole: async (userId, organizationId, role) => {
    await db
      .update(userOrganizationTable)
      .set({ role, syncedAt: new Date().toISOString() })
      .where(
        and(
          eq(userOrganizationTable.userId, userId),
          eq(userOrganizationTable.organizationId, organizationId),
        ),
      );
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

    return removed.length > 0 ? "removed" : "absent";
  },

  findOtherOwnerIdpId: async (organizationId, excludeIdpUserId) => {
    const [owner] = await db
      .select({ idpUserId: userTable.identityProviderId })
      .from(userOrganizationTable)
      .innerJoin(userTable, eq(userOrganizationTable.userId, userTable.id))
      .where(
        and(
          eq(userOrganizationTable.organizationId, organizationId),
          eq(userOrganizationTable.role, "owner"),
          ne(userTable.identityProviderId, excludeIdpUserId),
        ),
      )
      .limit(1);
    return owner?.idpUserId ?? null;
  },

  listMemberIdpIds: async (organizationId) => {
    const members = await db
      .select({ idpUserId: userTable.identityProviderId })
      .from(userOrganizationTable)
      .innerJoin(userTable, eq(userOrganizationTable.userId, userTable.id))
      .where(eq(userOrganizationTable.organizationId, organizationId));
    return members.map((m) => m.idpUserId);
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
