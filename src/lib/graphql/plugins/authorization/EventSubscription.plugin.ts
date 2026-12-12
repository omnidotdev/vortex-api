import { EXPORTABLE } from "graphile-export";
import { SafeError, context, sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import authorize from "lib/warden/authorize";

import type { PlanWrapperFn } from "postgraphile/utils";
import type { MutationScope } from "./types";

/**
 * Validate event subscription permissions via Warden.
 *
 * - Update/Delete: Admin+ in the subscription's owning organization
 *
 * There is no GraphQL create: subscriptions are created through the REST API
 * (`POST /api/v1/subscriptions`), which validates and seals the target URL and
 * generates the signing secret. Both stay out of the GraphQL schema
 */
const validatePermissions = (propName: string, scope: MutationScope) =>
  EXPORTABLE(
    (
      SafeError,
      context,
      sideEffect,
      propName,
      scope,
      authorize,
    ): PlanWrapperFn =>
      (plan, _, fieldArgs) => {
        const $input = fieldArgs.getRaw(["input", propName]) as any;
        const $observer = context().get("observer");
        const $db = context().get("db");

        sideEffect(
          [$input, $observer, $db],
          async ([input, observer, db]: readonly any[]) => {
            if (!observer) throw new SafeError("Unauthorized");
            if (scope === "create") throw new SafeError("Unauthorized");

            const subscription =
              await db.query.eventSubscriptionTable.findFirst({
                where: (table: any, { eq }: any) => eq(table.id, input),
              });

            if (!subscription)
              throw new SafeError("Event subscription not found");

            const allowed = await authorize(
              observer.identityProviderId,
              "organization",
              subscription.organizationId,
              "admin",
            );
            if (!allowed) throw new SafeError("Unauthorized");
          },
        );

        return plan();
      },
    [SafeError, context, sideEffect, propName, scope, authorize],
  );

/**
 * Authorization plugin for event subscriptions.
 *
 * Requires admin+ role in the subscription's organization for update and
 * delete. Create is REST-only (see `validatePermissions`)
 */
const EventSubscriptionPlugin = wrapPlans({
  Mutation: {
    updateEventSubscription: validatePermissions("rowId", "update"),
    deleteEventSubscription: validatePermissions("rowId", "delete"),
  },
});

export default EventSubscriptionPlugin;
