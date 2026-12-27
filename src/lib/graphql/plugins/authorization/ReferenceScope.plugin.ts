/**
 * Cross-tenant reference guard for generated create and update mutations.
 *
 * The entity authorization plugins check that the caller may write rows of
 * the target organization, but a row can also point at another tenant row
 * through a foreign id (a routing rule's `workflowId`, an integration's
 * `mcpServerId`). Unchecked, an admin of one organization could link their row
 * to another organization's workflow, route their own events into it, and read
 * it back through the relation.
 *
 * Every foreign id a mutation accepts must reference a row of the same
 * organization as the row being written: the input's `organizationId` on
 * create, the stored row's organization on update (a row's organization is
 * fixed at creation). A reference to another organization's row, or to a row
 * that does not exist, is refused with the same "not found" either way, so the
 * check cannot be used to probe other tenants' ids.
 *
 * Foreign ids into shared catalogs (`definitionId`) need no check. Columns that
 * name a user (`createdBy`, `authorId`) are not writable through GraphQL at
 * all (see the smart tags in `graphile.config`). A new foreign key on a
 * writable table must be listed here; the schema surface test fails until it is
 */

import { sql } from "drizzle-orm";
import { SafeError, context, sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import type { dbPool } from "lib/db/db";
import type { PlanWrapperFn } from "postgraphile/utils";

/** Tenant tables a writable row may reference */
type ReferencedTable = "event_schema" | "mcp_server" | "workflow";

/** A generated entity whose create and update mutations are guarded */
interface ReferenceRule {
  /** Table the mutation writes */
  table: string;
  /** Field of the create input that holds the new row */
  inputField: string;
  /** Foreign id fields (GraphQL names) and the table each references */
  references: Readonly<Record<string, ReferencedTable>>;
}

/** Human label of a referenced table, for the refusal message */
const LABELS: Record<ReferencedTable, string> = {
  event_schema: "Event schema",
  mcp_server: "MCP server",
  workflow: "Workflow",
};

/** Every writable entity with a foreign id into a tenant table */
const RULES: Record<string, ReferenceRule> = {
  EventRoutingRule: {
    table: "event_routing_rule",
    inputField: "eventRoutingRule",
    references: { workflowId: "workflow" },
  },
  EventSchema: {
    table: "event_schema",
    inputField: "eventSchema",
    references: { previousVersionId: "event_schema" },
  },
  Integration: {
    table: "integration",
    inputField: "integration",
    references: { mcpServerId: "mcp_server" },
  },
};

/** Read the organization a row belongs to, or null when it does not exist */
const organizationOf = async (
  db: typeof dbPool,
  table: string,
  id: string,
): Promise<string | null> => {
  const result = await db.execute<{ organization_id: string }>(
    sql`select organization_id from ${sql.identifier(table)} where id = ${id}`,
  );

  return result.rows[0]?.organization_id ?? null;
};

/**
 * Refuse any foreign id in `values` that does not reference a row of
 * `organizationId`. Fields that are absent or null reference nothing
 */
const assertReferencesInOrganization = async (
  db: typeof dbPool,
  references: Readonly<Record<string, ReferencedTable>>,
  values: Record<string, unknown> | null | undefined,
  organizationId: string,
): Promise<void> => {
  for (const [field, table] of Object.entries(references)) {
    const id = values?.[field];
    if (id === undefined || id === null) continue;

    const referencedOrganization =
      typeof id === "string" ? await organizationOf(db, table, id) : null;

    if (referencedOrganization !== organizationId) {
      throw new SafeError(`${LABELS[table]} not found`);
    }
  }
};

/**
 * Refuse unless the caller belongs to `organizationId`, judged by the
 * organizations of the caller's current session. The entity authorization
 * plugin also checks this, but through Warden's cached answer, which can lag a
 * removal; refusing here closes that window. The refusal matches the entity
 * plugin's, and it comes before any reference is looked up, so it never
 * reveals another tenant's rows
 */
const assertMember = (organizationIds: unknown, organizationId: string) => {
  if (
    !Array.isArray(organizationIds) ||
    !organizationIds.includes(organizationId)
  ) {
    throw new SafeError("Unauthorized");
  }
};

/** Guard a create mutation: references must belong to the new row's org */
const guardCreate =
  (rule: ReferenceRule): PlanWrapperFn =>
  (plan, _, fieldArgs) => {
    const $row = fieldArgs.getRaw(["input", rule.inputField]);
    const $db = context().get("db");
    const $organizationIds = context().get("organizationIds");

    sideEffect([$row, $db, $organizationIds], async ([row, db, orgIds]) => {
      const values = row as Record<string, unknown> | null;
      const organizationId = values?.organizationId;
      if (typeof organizationId !== "string") return;
      assertMember(orgIds, organizationId);

      await assertReferencesInOrganization(
        db,
        rule.references,
        values,
        organizationId,
      );
    });

    return plan();
  };

/** Guard an update mutation: references must belong to the stored row's org */
const guardUpdate =
  (rule: ReferenceRule): PlanWrapperFn =>
  (plan, _, fieldArgs) => {
    const $rowId = fieldArgs.getRaw(["input", "rowId"]);
    const $patch = fieldArgs.getRaw(["input", "patch"]);
    const $db = context().get("db");
    const $organizationIds = context().get("organizationIds");

    sideEffect(
      [$rowId, $patch, $db, $organizationIds],
      async ([rowId, patch, db, orgIds]) => {
        const values = patch as Record<string, unknown> | null;
        const touchesReference = Object.keys(rule.references).some(
          (field) => values?.[field] !== undefined && values?.[field] !== null,
        );
        if (!touchesReference || typeof rowId !== "string") return;

        const organizationId = await organizationOf(db, rule.table, rowId);
        // A missing row is the entity authorization plugin's refusal
        if (!organizationId) return;
        assertMember(orgIds, organizationId);

        await assertReferencesInOrganization(
          db,
          rule.references,
          values,
          organizationId,
        );
      },
    );

    return plan();
  };

/**
 * Every foreign id field the guard checks, by input type. The schema surface
 * test uses it so a new foreign key on a writable table fails until reviewed
 */
export const GUARDED_REFERENCE_FIELDS: Readonly<
  Record<string, ReadonlySet<string>>
> = Object.fromEntries(
  Object.entries(RULES).flatMap(([entity, rule]) => {
    const fields = new Set(Object.keys(rule.references));

    return [
      [`${entity}Input`, fields],
      [`${entity}Patch`, fields],
    ];
  }),
);

const ReferenceScopePlugin = wrapPlans({
  Mutation: Object.fromEntries(
    Object.entries(RULES).flatMap(([entity, rule]) => [
      [`create${entity}`, guardCreate(rule)],
      [`update${entity}`, guardUpdate(rule)],
    ]),
  ),
});

export default ReferenceScopePlugin;
