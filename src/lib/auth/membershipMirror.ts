/**
 * Which workspaces a signed-in request may act in, and how far Vortex's copy
 * of a user's memberships (`user_organization`) is trusted for that.
 *
 * Gatekeeper's userinfo answer is the live truth. When it carries the
 * organizations claim, the request is authorized from that claim and the copy
 * is brought in line with it: every claimed membership is written back with
 * `syncedAt` set to when Gatekeeper was asked for the claims, and every other
 * one of the user's rows is dropped. The REST API and GraphQL both go through
 * here, so a request on either prunes a membership Gatekeeper no longer lists.
 *
 * Membership events are ordered against `syncedAt` (a `member.removed` older
 * than the copy is taken as superseded), and claims can be written back well
 * after they were answered (GraphQL serves a token's claims from a cache for
 * 30 seconds, longer through an identity provider outage). So the stamp is
 * when the claims were checked, never the write time, and claims never
 * overwrite or prune a row something confirmed after they were checked (a
 * membership event, or fresher claims): stale claims would otherwise look
 * newer than a removal made after them and keep the membership alive.
 * A removal deletes the row, leaving nothing to compare with, so it leaves a
 * record (`membership_removal`), and claims checked before it neither write
 * the workspace back nor authorize it.
 *
 * The claim can be absent: a token issued without the `organization` scope,
 * a user Gatekeeper lists no workspace for (releases before the empty list
 * omitted the claim; an empty list prunes every row like any other claim), or
 * a claims error on its side. Only then is the copy
 * consulted, and only rows something confirmed within
 * {@link MEMBERSHIP_FRESHNESS_MS}: a claims-bearing request, a membership event
 * from Gatekeeper, or a role change. A row nothing has touched for longer may
 * be a membership whose removal never arrived, so it grants nothing.
 *
 * The copy is not swept: it also backs the member list a workspace shows and
 * carries the workspace's billing account, both of which must keep members
 * who simply have not signed in lately. Removals reach it as
 * `gatekeeper.member.removed` events, and the freshness bound keeps a row the
 * event never reached from granting anything
 */

import {
  and,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  notInArray,
  or,
} from "drizzle-orm";

import { membershipRemovalTable, userOrganizationTable } from "lib/db/schema";

import type { dbPool } from "lib/db/db";
import type { InsertUserOrganization } from "lib/db/schema";
import type { MemberRole } from "lib/db/schema/userOrganization.table";

/** Claim key for organization claims in Gatekeeper's userinfo and tokens */
export const OMNI_CLAIMS_ORGANIZATIONS =
  "https://manifold.omni.dev/@omni/claims/organizations";

/**
 * How recently a copied membership must have been confirmed to count when the
 * claims cannot say. A day: the first-party app always sends the claims (and
 * refreshes the copy on every request), so the copy only stands in for a
 * token without them or a moment Gatekeeper cannot list them, and a day bounds
 * how long a removal that never arrived can keep its access that way
 */
export const MEMBERSHIP_FRESHNESS_MS = 24 * 60 * 60 * 1000;

export interface OrganizationClaim {
  id: string;
  slug: string;
  name?: string;
  type: "personal" | "team";
  roles?: string[];
  teams?: Array<{ id: string; name: string }>;
}

type Db = Pick<typeof dbPool, "insert" | "delete" | "select">;

const isOrganizationClaim = (value: unknown): value is OrganizationClaim =>
  !!value &&
  typeof value === "object" &&
  typeof (value as { id?: unknown }).id === "string";

/** The highest role a claim's roles grant */
const roleOf = (roles: string[] | undefined): MemberRole =>
  roles?.includes("owner")
    ? "owner"
    : roles?.includes("admin")
      ? "admin"
      : "member";

/**
 * The workspaces the user may act in for this request, from the claims when
 * they are present (writing them back to the copy and pruning the rest), and
 * otherwise from the copy's fresh rows
 * @param db - Database holding the copy
 * @param userId - Local Vortex user id
 * @param organizationClaims - The userinfo answer's organizations claim, as received
 * @param options.now - Current time in milliseconds, injectable for tests
 * @param options.claimsCheckedAt - When Gatekeeper was asked for the claims, in
 *   milliseconds; the copy is stamped with it. Defaults to `now`
 */
export const resolveMemberships = async (
  db: Db,
  userId: string,
  organizationClaims: unknown,
  {
    now = Date.now(),
    claimsCheckedAt = now,
  }: { now?: number; claimsCheckedAt?: number } = {},
): Promise<{ organizationIds: string[]; fromClaims: boolean }> => {
  if (Array.isArray(organizationClaims)) {
    const claimed = organizationClaims.filter(isOrganizationClaim);
    const syncedAt = new Date(claimsCheckedAt).toISOString();

    // A membership removed after the claims were checked is not theirs to
    // bring back: the removal deleted the row, so no `syncedAt` is left to
    // order the stale claims against, and the removal record stands in
    const removedSince =
      claimed.length > 0
        ? await db
            .select({ organizationId: membershipRemovalTable.organizationId })
            .from(membershipRemovalTable)
            .where(
              and(
                eq(membershipRemovalTable.userId, userId),
                inArray(
                  membershipRemovalTable.organizationId,
                  claimed.map((org) => org.id),
                ),
                gt(membershipRemovalTable.removedAt, syncedAt),
              ),
            )
        : [];
    const removed = new Set(removedSince.map((row) => row.organizationId));
    const claims = claimed.filter((org) => !removed.has(org.id));
    // only a row last confirmed before the claims were checked is theirs to
    // change; one confirmed since reflects a later state
    const confirmedBefore = or(
      isNull(userOrganizationTable.syncedAt),
      lt(userOrganizationTable.syncedAt, syncedAt),
    );

    for (const org of claims) {
      const membership: Omit<
        InsertUserOrganization,
        "userId" | "organizationId"
      > = {
        slug: org.slug ?? org.id,
        name: org.name,
        type: org.type === "personal" ? "personal" : "team",
        role: roleOf(org.roles),
        syncedAt,
      };

      await db
        .insert(userOrganizationTable)
        .values({ userId, organizationId: org.id, ...membership })
        .onConflictDoUpdate({
          target: [
            userOrganizationTable.userId,
            userOrganizationTable.organizationId,
          ],
          set: { ...membership, updatedAt: new Date(now).toISOString() },
          setWhere: confirmedBefore,
        });
    }

    const organizationIds = claims.map((org) => org.id);

    // Drop every membership the claim no longer lists (all of them when it
    // lists none)
    await db
      .delete(userOrganizationTable)
      .where(
        and(
          eq(userOrganizationTable.userId, userId),
          organizationIds.length > 0
            ? notInArray(userOrganizationTable.organizationId, organizationIds)
            : undefined,
          confirmedBefore,
        ),
      );

    return { organizationIds, fromClaims: true };
  }

  const rows = await db
    .select({ organizationId: userOrganizationTable.organizationId })
    .from(userOrganizationTable)
    .where(
      and(
        eq(userOrganizationTable.userId, userId),
        gte(
          userOrganizationTable.syncedAt,
          new Date(now - MEMBERSHIP_FRESHNESS_MS).toISOString(),
        ),
      ),
    );

  return {
    organizationIds: rows.map((row) => row.organizationId),
    fromClaims: false,
  };
};
