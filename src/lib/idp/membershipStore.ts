/**
 * Vortex's mirror of Gatekeeper organization memberships, as the IDP webhook
 * handlers read and write it.
 *
 * Every write names one (user, organization) pair: a membership event concerns
 * one organization, so it must never touch the user's other memberships.
 * Handlers take this as a seam so tests can drive them without a database.
 */

import { recordDeletedIdentity } from "@omnidotdev/providers/deleted-identity";
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";

import { dbPool } from "lib/db/db";
import {
  deadLetterEventTable,
  eventLogTable,
  eventRoutingRuleTable,
  eventSchemaTable,
  eventSubscriptionTable,
  fnTable,
  integrationTable,
  mcpServerTable,
  membershipRemovalTable,
  oauthStateTable,
  pluginTable,
  rivetGraphTable,
  userOrganizationTable,
  userTable,
  workflowExecutorConfigTable,
  workflowPermissionTable,
  workflowTable,
  workflowVersionTable,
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
  /**
   * Record a Gatekeeper account as deleted, whether or not vortex knew it, so
   * a token still valid afterwards cannot create its user again, and in the
   * same transaction delete what vortex keeps for the account and nothing of any
   * workspace's: its membership removal records and its user row, whose
   * memberships and per-workflow grants cascade. Workflows, versions, plugins,
   * and grants it made stay with their workspaces, their creator cleared by
   * the schema (`set null`). A workspace's data, the personal one's included,
   * goes only through `organization.deleted`, which Gatekeeper sends for it:
   * the mirrored workspace type can be stale (a transferred personal workspace
   * becomes a team one), so it never decides what to delete. Answers whether
   * there was an account to delete, so a redelivery finds none and changes
   * nothing
   */
  deleteAccountData(idpUserId: string): Promise<boolean>;
}

type Db = Pick<
  typeof dbPool,
  "query" | "select" | "update" | "delete" | "insert" | "transaction"
>;

/** A transaction on the store's database */
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * How long a removal record is kept: far longer than any claims are cached
 * (seconds, a minute or so through an identity provider outage), after which
 * no claims checked before the removal can still be written back
 */
const REMOVAL_RECORD_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Lock the organizations' workflow rows, then their membership rows, then
 * their plugin rows, each set in id order. `organization.deleted` deletes those
 * rows, and `user.deleted` deletes or detaches the account's among them (its
 * memberships and grants, the workflows, versions, and plugins it made), and
 * Gatekeeper can send both at once. Taking these locks first, in this one
 * order, in both paths, makes either wait for the other instead of
 * deadlocking with it
 */
const lockOrganizations = async (tx: Tx, organizationIds: string[]) => {
  if (organizationIds.length === 0) return;

  await tx
    .select({ id: workflowTable.id })
    .from(workflowTable)
    .where(inArray(workflowTable.organizationId, organizationIds))
    .orderBy(workflowTable.id)
    .for("update");
  await tx
    .select({ id: userOrganizationTable.id })
    .from(userOrganizationTable)
    .where(inArray(userOrganizationTable.organizationId, organizationIds))
    .orderBy(userOrganizationTable.id)
    .for("update");
  await tx
    .select({ id: pluginTable.id })
    .from(pluginTable)
    .where(inArray(pluginTable.organizationId, organizationIds))
    .orderBy(pluginTable.id)
    .for("update");
};

/**
 * Delete everything vortex keeps for an organization, inside a transaction
 * that already holds its locks (see lockOrganizations). Workflow deletes
 * cascade to runs, step logs, approvals, routing rules, and per-workflow
 * grants; integrations to their OAuth tokens; plugins to their usage;
 * subscriptions to their deliveries. Usage counters stay: they hold no
 * personal data and back the period's billing
 */
const deleteOrganizationRows = async (tx: Tx, organizationId: string) => {
  for (const table of [
    workflowTable,
    eventRoutingRuleTable,
    deadLetterEventTable,
    eventSubscriptionTable,
    eventSchemaTable,
    eventLogTable,
    integrationTable,
    oauthStateTable,
    pluginTable,
    mcpServerTable,
    fnTable,
    rivetGraphTable,
    workflowExecutorConfigTable,
    userOrganizationTable,
  ]) {
    await tx.delete(table).where(eq(table.organizationId, organizationId));
  }
};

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

  deleteOrganizationData: (organizationId) =>
    db.transaction(async (tx) => {
      await lockOrganizations(tx, [organizationId]);
      await deleteOrganizationRows(tx, organizationId);
    }),

  deleteAccountData: (idpUserId) =>
    db.transaction(
      async (tx) => {
        // First, since it takes the account's identity lock: before any row lock,
        // and before the user is read, so a sign-in creating the user either
        // commits before that read or waits and is refused
        await recordDeletedIdentity(tx, idpUserId);

        const [user] = await tx
          .select({ id: userTable.id })
          .from(userTable)
          .where(eq(userTable.identityProviderId, idpUserId));
        if (!user) return false;

        // Every workspace whose rows the user delete cascades into: those the
        // account is a member of, and those holding workflows, versions,
        // grants, or plugins it made
        const touched = await tx
          .select({ organizationId: userOrganizationTable.organizationId })
          .from(userOrganizationTable)
          .where(eq(userOrganizationTable.userId, user.id))
          .union(
            tx
              .select({ organizationId: workflowTable.organizationId })
              .from(workflowTable)
              .where(eq(workflowTable.createdBy, user.id)),
          )
          .union(
            tx
              .select({ organizationId: workflowTable.organizationId })
              .from(workflowTable)
              .innerJoin(
                workflowVersionTable,
                eq(workflowVersionTable.workflowId, workflowTable.id),
              )
              .where(eq(workflowVersionTable.createdBy, user.id)),
          )
          .union(
            tx
              .select({ organizationId: workflowTable.organizationId })
              .from(workflowTable)
              .innerJoin(
                workflowPermissionTable,
                eq(workflowPermissionTable.workflowId, workflowTable.id),
              )
              .where(
                or(
                  eq(workflowPermissionTable.userId, user.id),
                  eq(workflowPermissionTable.grantedBy, user.id),
                ),
              ),
          )
          .union(
            tx
              .select({ organizationId: pluginTable.organizationId })
              .from(pluginTable)
              .where(eq(pluginTable.authorId, user.id)),
          );

        // Same order as organization.deleted (see lockOrganizations)
        await lockOrganizations(
          tx,
          touched.map((row) => row.organizationId).sort(),
        );

        // Keyed by the local user id without a foreign key, so nothing cascades
        await tx
          .delete(membershipRemovalTable)
          .where(eq(membershipRemovalTable.userId, user.id));

        // A concurrent delivery may have deleted it already: then nothing is left
        const deleted = await tx
          .delete(userTable)
          .where(eq(userTable.id, user.id))
          .returning({ id: userTable.id });

        return deleted.length > 0;
      },
      // The identity lock needs it, whatever the database default
      { isolationLevel: "read committed" },
    ),
});
