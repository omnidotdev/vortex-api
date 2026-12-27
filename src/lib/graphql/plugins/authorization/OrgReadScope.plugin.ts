/**
 * Organization read scope, applied to every select of a tenant table.
 *
 * `OrganizationScopePlugin` scopes the root Query fields, but a row reached
 * through a relation (`eventRoutingRule { workflow }`, `workflowRun {
 * workflow }`, `integration { mcpServer }`) is fetched by a select of its own
 * that those root wrappers never see. A row that points across tenants (a
 * routing rule linked to another organization's workflow) would then read the
 * other organization's row, secrets included.
 *
 * Each rule here is a resource `selectAuth`: a condition grafast attaches to
 * EVERY select of that table, whichever path reaches it (root fields, forward
 * and backward relations, mutation payloads, the Relay `node` lookup,
 * aggregates). A caller with no organizations matches `ANY('{}')`, which is
 * false, so an anonymous request reads no tenant rows.
 *
 * Filtering through a relation runs its own subquery that `selectAuth` never
 * sees, so relation filters are turned off (`NoRelationFiltersPlugin`).
 *
 * A new table must get a rule here or be listed as a shared catalog; the
 * schema surface test fails until it is
 */

import { TYPES, listOfCodec } from "postgraphile/@dataplan/pg";
import { context, lambda } from "postgraphile/grafast";

import type { PgSelectStep } from "postgraphile/@dataplan/pg";
import type { SQL } from "postgraphile/pg-sql2";

/** A read rule, applied to every select of its table */
type SelectAuth = ($select: PgSelectStep) => void;

/** The caller's organization ids, bound as a `text[]` placeholder */
const organizationIdsPlaceholder = ($select: PgSelectStep): SQL => {
  const $organizationIds = lambda(
    context().get("organizationIds"),
    (organizationIds: unknown) =>
      Array.isArray(organizationIds) ? (organizationIds as string[]) : [],
    true,
  );

  return $select.placeholder($organizationIds, listOfCodec(TYPES.text));
};

/** The caller's user id, bound as a `uuid` placeholder (null when anonymous) */
const observerIdPlaceholder = ($select: PgSelectStep): SQL => {
  const $observerId = lambda(
    context().get("observer"),
    (observer: { id?: string } | null | undefined) => observer?.id ?? null,
    true,
  );

  return $select.placeholder($observerId, TYPES.uuid);
};

/** Rows with an `organization_id` in one of the caller's organizations */
const byOrganization: SelectAuth = ($select) => {
  const organizationIds = organizationIdsPlaceholder($select);

  $select.where(
    ({ sql }) =>
      sql`${$select.alias}.organization_id = any (${organizationIds})`,
  );
};

/** Public rows, plus rows of the caller's organizations */
const publicOrByOrganization: SelectAuth = ($select) => {
  const organizationIds = organizationIdsPlaceholder($select);

  $select.where(
    ({ sql }) =>
      sql`(${$select.alias}.visibility = 'public' or ${$select.alias}.organization_id = any (${organizationIds}))`,
  );
};

/**
 * Rows whose parent, reached through `foreignKey`, belongs to one of the
 * caller's organizations
 */
const byParentOrganization =
  (foreignKey: string, parentTable: string): SelectAuth =>
  ($select) => {
    const organizationIds = organizationIdsPlaceholder($select);

    $select.where(
      ({ sql }) =>
        sql`exists (select 1 from ${sql.identifier(parentTable)} as parent where parent.id = ${$select.alias}.${sql.identifier(foreignKey)} and parent.organization_id = any (${organizationIds}))`,
    );
  };

/** Workflow step logs, through their run's workflow */
const byRunWorkflowOrganization: SelectAuth = ($select) => {
  const organizationIds = organizationIdsPlaceholder($select);

  $select.where(
    ({ sql }) =>
      sql`exists (select 1 from workflow_run as run join workflow as wf on wf.id = run.workflow_id where run.id = ${$select.alias}.workflow_run_id and wf.organization_id = any (${organizationIds}))`,
  );
};

/**
 * Users: the caller, and members of one of the caller's organizations (a
 * workflow version's author, a plugin's author). Anyone else reads as null
 */
const selfOrCoMember: SelectAuth = ($select) => {
  const observerId = observerIdPlaceholder($select);
  const organizationIds = organizationIdsPlaceholder($select);

  $select.where(
    ({ sql }) =>
      sql`(${$select.alias}.id = ${observerId} or exists (select 1 from user_organization as membership where membership.user_id = ${$select.alias}.id and membership.organization_id = any (${organizationIds})))`,
  );
};

/** Table name to its read rule */
const READ_RULES: Record<string, SelectAuth> = {
  approval_request: byOrganization,
  dead_letter_event: byOrganization,
  event_log: byOrganization,
  event_routing_rule: byOrganization,
  event_schema: publicOrByOrganization,
  event_subscription: byOrganization,
  fn: byOrganization,
  integration: byOrganization,
  mcp_server: byOrganization,
  oauth_state: byOrganization,
  oauth_token: byOrganization,
  plugin: byOrganization,
  plugin_usage: byOrganization,
  rivet_graph: byOrganization,
  saga_run: byOrganization,
  saga_step_log: byParentOrganization("saga_run_id", "saga_run"),
  subscription_delivery: byOrganization,
  subscription_delivery_attempt: byOrganization,
  user: selfOrCoMember,
  user_organization: byOrganization,
  workflow: byOrganization,
  workflow_executor_config: byOrganization,
  workflow_run: byParentOrganization("workflow_id", "workflow"),
  workflow_step_log: byRunWorkflowOrganization,
  workflow_version: byParentOrganization("workflow_id", "workflow"),
};

/**
 * Tables every signed-in caller may read: shared catalogs with no
 * organization data
 */
export const CATALOG_TABLES: ReadonlySet<string> = new Set([
  "integration_definition",
  "plugin_marketplace",
  "workflow_template",
]);

/** Every table with a read rule */
export const ORG_READ_SCOPED_TABLES: ReadonlySet<string> = new Set(
  Object.keys(READ_RULES),
);

const OrgReadScopePlugin: GraphileConfig.Plugin = {
  name: "OrgReadScopePlugin",
  version: "1.0.0",
  description: "Scopes every GraphQL read of tenant data to the caller",
  gather: {
    hooks: {
      pgTables_PgResourceOptions(_info, event) {
        const rule = READ_RULES[event.pgClass.relname];
        if (rule) event.resourceOptions.selectAuth = rule;
      },
    },
  },
};

/**
 * Turn off filtering by relations (`filter: { workflow: { ... } }`). A
 * relation filter runs its own subquery that the read rules above never see,
 * so from a row in the caller's scope it could test rows outside it. This
 * release of the connection filter plugin ignores its
 * `connectionFilterRelations` option, so the behavior is removed here. Filters
 * on a row's own columns are unaffected, and vortex-app filters through no
 * relation. Ordering by a relation's aggregates (`orderBy:
 * INTEGRATIONS_BY_DEFINITION_ID_COUNT_DESC`) builds the same kind of unscoped
 * subquery, and cursors carry the sort values, so it is removed too
 */
export const NoRelationFiltersPlugin: GraphileConfig.Plugin = {
  name: "NoRelationFiltersPlugin",
  version: "1.0.0",
  schema: {
    entityBehavior: {
      pgCodecRelation: {
        // An override applies after every inferred behavior, including the
        // `filterBy` the connection filter plugin adds to each relation
        override: {
          provides: ["NoRelationFiltersPlugin"],
          callback: (behavior) => [
            behavior,
            "-filterBy",
            // Declared by pg-aggregates, whose behavior types are not loaded here
            "-manyRelation:aggregates:orderBy" as GraphileBuild.BehaviorString,
          ],
        },
      },
    },
  },
};

export default OrgReadScopePlugin;
