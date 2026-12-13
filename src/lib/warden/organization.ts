/**
 * Organization authorization helpers.
 *
 * Organization members automatically get organization access via OpenFGA model:
 * - org owner -> org admin
 * - org admin -> org member
 *
 * Membership grants and revokes are plain tuple writes and deletes (see the IDP
 * webhook handlers); ownership moves through {@link transferOrganizationOwnership}
 * so an org never has zero owners.
 */

import { AUTHZ_API_URL } from "lib/config/env.config";
import { deleteTuples, writeTuples } from "./client";

/**
 * Collaborators for {@link transferOrganizationOwnership}. Each defaults to the
 * real implementation; tests inject fakes to assert the write-before-delete
 * ordering without hitting Warden.
 */
interface TransferOwnershipDeps {
  authzApiUrl?: string;
  writeTuples?: typeof writeTuples;
  deleteTuples?: typeof deleteTuples;
}

/**
 * Transfer organization ownership to a new user.
 *
 * Writes the new owner tuple first, then removes the old one, so a failure
 * between the two leaves two owners (recoverable) rather than zero owners
 * (catastrophic).
 *
 * @param organizationId - The organization ID
 * @param currentOwnerId - The current owner user ID
 * @param newOwnerId - The new owner user ID
 */
export async function transferOrganizationOwnership(
  organizationId: string,
  currentOwnerId: string,
  newOwnerId: string,
  deps: TransferOwnershipDeps = {},
): Promise<void> {
  const {
    authzApiUrl = AUTHZ_API_URL,
    writeTuples: write = writeTuples,
    deleteTuples: remove = deleteTuples,
  } = deps;

  if (!authzApiUrl) return;

  // Write new owner first, then remove old. If the delete fails we have
  // two owners (recoverable) instead of zero owners (catastrophic)
  await write(authzApiUrl, [
    {
      user: `user:${newOwnerId}`,
      relation: "owner",
      object: `organization:${organizationId}`,
    },
  ]);

  await remove(authzApiUrl, [
    {
      user: `user:${currentOwnerId}`,
      relation: "owner",
      object: `organization:${organizationId}`,
    },
  ]);
}
