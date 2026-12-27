import { useGenericAuth } from "@envelop/generic-auth";
import { AuthenticationError } from "@omnidotdev/providers";
import { upsertActiveUser } from "@omnidotdev/providers/deleted-identity";
import { eq } from "drizzle-orm";
import {
  GraphQLError,
  Kind,
  OperationTypeNode,
  getOperationAST,
} from "graphql";

import {
  OMNI_CLAIMS_ORGANIZATIONS,
  resolveMemberships,
} from "lib/auth/membershipMirror";
import { verifyVortexAccessToken } from "lib/auth/session";
import {
  SELF_HOST_ORG_ID,
  SELF_HOST_OWNER_EMAIL,
  SELF_HOST_OWNER_IDP_ID,
  SELF_HOST_OWNER_NAME,
  SELF_HOST_OWNER_USER_ID,
  isSelfHost,
} from "lib/config/env.config";
import { userOrganizationTable, userTable } from "lib/db/schema";
import logger from "lib/logger";
import describeError from "lib/logging/describeError";

import type { ResolveUserFn } from "@envelop/generic-auth";
import type { DocumentNode, OperationDefinitionNode } from "graphql";
import type { VerifyVortexAccessToken } from "lib/auth/session";
import type { InsertUser, SelectUser } from "lib/db/schema";
import type { GraphQLContext } from "lib/graphql/createGraphqlContext";

/**
 * Validate user session and resolve user if successful.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth#getting-started
 */
export const createResolveUser =
  (
    verify: VerifyVortexAccessToken = verifyVortexAccessToken,
  ): ResolveUserFn<SelectUser, GraphQLContext> =>
  async (ctx) => {
    try {
      // Self-host single-owner mode: there is no external Gatekeeper to validate
      // a token against, so resolve every request to the fixed owner. Ensure the
      // owner row and its membership exist (workflow `createdBy` and org scoping
      // FK to them) and pin RLS to the self-host organization. The owner is a
      // fixed id, never a Gatekeeper account, so it has no deletion to check
      if (isSelfHost) {
        await ctx.db
          .insert(userTable)
          .values({
            id: SELF_HOST_OWNER_USER_ID,
            identityProviderId: SELF_HOST_OWNER_IDP_ID,
            email: SELF_HOST_OWNER_EMAIL,
            name: SELF_HOST_OWNER_NAME,
          })
          .onConflictDoNothing({ target: userTable.id });

        await ctx.db
          .insert(userOrganizationTable)
          .values({
            userId: SELF_HOST_OWNER_USER_ID,
            organizationId: SELF_HOST_ORG_ID,
            slug: SELF_HOST_ORG_ID,
            name: "Self-Host",
            type: "team",
            role: "owner",
            syncedAt: new Date().toISOString(),
          })
          .onConflictDoNothing({
            target: [
              userOrganizationTable.userId,
              userOrganizationTable.organizationId,
            ],
          });

        const owner = await ctx.db.query.userTable.findFirst({
          where: (table, { eq: eqOp }) =>
            eqOp(table.id, SELF_HOST_OWNER_USER_ID),
        });

        if (!owner) return null;

        (ctx as GraphQLContext).organizationIds = [SELF_HOST_ORG_ID];
        (ctx as GraphQLContext).pgSettings = {
          "app.user_id": owner.id,
          "app.organization_ids": `{${SELF_HOST_ORG_ID}}`,
        };

        return owner;
      }

      const accessToken = ctx.request.headers
        .get("authorization")
        ?.split("Bearer ")[1];

      if (!accessToken) {
        logger.debug("No access token found in request");
        return null;
      }

      // A JWT must be a Vortex access token (signature, issuer, audience,
      // `scope`); every token is then checked by userinfo, cached for 30 seconds.
      // The claims keep when Gatekeeper was asked for them, which the membership
      // copy is stamped with
      const { claims, checkedAt } = await verify(accessToken);

      if (!claims.email)
        throw new AuthenticationError(
          "Missing required 'email' claim",
          "MISSING_EMAIL_CLAIM",
        );

      const insertedUser: InsertUser = {
        identityProviderId: claims.sub,
        name: claims.name ?? claims.preferred_username ?? claims.email,
        email: claims.email,
        avatarUrl: claims.picture,
      };

      const { identityProviderId, ...rest } = insertedUser;

      // An existing user is refreshed with no identity lock: `user.deleted`
      // records the account and deletes its user in one transaction, so a user
      // found here belongs to an account not yet deleted. Every path that
      // creates a user row must go through `upsertActiveUser`, or this lookup
      // would let a deleted account back in
      const [existing] = await ctx.db
        .update(userTable)
        .set({ ...rest, updatedAt: new Date().toISOString() })
        .where(eq(userTable.identityProviderId, identityProviderId))
        .returning();

      // A missing user is created under the identity lock shared with
      // `user.deleted`, and refused (null) once the account was deleted, since
      // its token can outlive the deletion
      const user =
        existing ??
        (await upsertActiveUser(ctx.db, identityProviderId, async (tx) => {
          const [upserted] = await tx
            .insert(userTable)
            .values(insertedUser)
            .onConflictDoUpdate({
              target: userTable.identityProviderId,
              set: { ...rest, updatedAt: new Date().toISOString() },
            })
            .returning();

          return upserted;
        }));

      if (!user) {
        logger.warn("Sign-in refused: the account was deleted");
        return null;
      }

      // Workspaces from the live claims, written back to Vortex's copy, or
      // without them only the copy's recently confirmed rows
      const { organizationIds } = await resolveMemberships(
        ctx.db,
        user.id,
        claims[OMNI_CLAIMS_ORGANIZATIONS],
        { claimsCheckedAt: checkedAt },
      );

      // Inject pgSettings for Postgres RLS organization scoping
      (ctx as GraphQLContext).organizationIds = organizationIds;
      (ctx as GraphQLContext).pgSettings = {
        "app.user_id": user.id,
        "app.organization_ids": `{${organizationIds.join(",")}}`,
      };

      return user;
    } catch (err) {
      if (err instanceof AuthenticationError) {
        logger.error("Authentication failed", {
          code: err.code,
          error: err.message,
        });
      } else {
        logger.error("Unexpected authentication error", {
          error: describeError(err),
        });
      }

      return null;
    }
  };

/** Resolve the request's user with Vortex's access token check */
export const resolveUser = createResolveUser();

/**
 * User resolution plugin.
 *
 * Uses "resolve-only" mode: resolves the user when a valid token is present
 * and sets `observer` on the GraphQL context. The authentication gate
 * (below) blocks unauthenticated requests from accessing data.
 *
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth
 */
const resolveUserPlugin = useGenericAuth({
  contextFieldName: "observer",
  resolveUserFn: resolveUser,
  mode: "resolve-only",
});

/** Top-level query field names that are allowed without authentication */
const PUBLIC_FIELDS = new Set(["__schema", "__type"]);

/**
 * Whether an operation is a query whose every root selection is a plain
 * introspection field. Fragment spreads and inline fragments are refused, since
 * they could carry other fields, and the operation's name plays no part
 */
const isIntrospectionOnly = (
  operation: OperationDefinitionNode | null | undefined,
): boolean =>
  operation?.operation === OperationTypeNode.QUERY &&
  operation.selectionSet.selections.length > 0 &&
  operation.selectionSet.selections.every(
    (selection) =>
      selection.kind === Kind.FIELD && PUBLIC_FIELDS.has(selection.name.value),
  );

/**
 * Authentication gate plugin.
 *
 * Fails closed: any request without a resolved `observer` is rejected,
 * except introspection queries which are allowed for tooling compatibility
 * (production introspection is separately disabled by
 * `useDisableIntrospection`).
 *
 * A Bearer token that fails resolution (garbage token, revoked token, or the
 * IDP being unreachable) leaves `observer` null, so it is treated exactly like
 * an anonymous request and denied. This is intentional: serving data on a token
 * we could not validate is a fail-open hole, and downstream org scoping must
 * never be the only thing standing between an unauthenticated caller and tenant
 * data.
 */
export const authenticationGatePlugin = {
  onExecute({
    args,
  }: {
    args: {
      contextValue: {
        observer: SelectUser | null;
      };
      document: DocumentNode;
      operationName?: string | null;
    };
  }) {
    const { contextValue, document, operationName } = args;

    // Allow requests that already have a resolved user
    if (contextValue.observer) return;

    // No resolved user: allow only an introspection query, judged on the
    // operation that actually runs, not on any other operation in the document
    if (isIntrospectionOnly(getOperationAST(document, operationName))) return;

    throw new GraphQLError("Authentication required", {
      extensions: { code: "UNAUTHENTICATED" },
    });
  },
};

/**
 * Authentication plugins.
 *
 * `resolveUserPlugin` resolves the user from Bearer token and sets `observer`
 * on the GraphQL context. `authenticationGatePlugin` fails closed: it blocks
 * every request without a resolved `observer` (anonymous, or a token that
 * failed resolution) while allowing introspection queries through.
 * OrganizationScopePlugin further ensures queries return only data belonging
 * to the user's organizations.
 */
const authenticationPlugin = [resolveUserPlugin, authenticationGatePlugin];

export default authenticationPlugin;
