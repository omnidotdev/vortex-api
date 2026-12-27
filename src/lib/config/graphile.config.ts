import { PgAggregatesPreset } from "@graphile/pg-aggregates";
import { PgSimplifyInflectionPreset } from "@graphile/simplify-inflection";
import { deletedIdentitySmartTags } from "@omnidotdev/providers/deleted-identity";
import { makePgSmartTagsPlugin } from "graphile-utils";
import { makePgService } from "postgraphile/adaptors/pg";
import { PostGraphileAmberPreset } from "postgraphile/presets/amber";
import { PostGraphileConnectionFilterPreset } from "postgraphile-plugin-connection-filter";

import {
  DeadLetterEventPlugin,
  EventLogPlugin,
  EventRoutingRulePlugin,
  EventSchemaPlugin,
  EventSubscriptionPlugin,
  IntegrationPlugin,
  McpServerPlugin,
  NoRelationFiltersPlugin,
  OrgReadScopePlugin,
  OrganizationScopePlugin,
  PluginPlugin,
  ReferenceScopePlugin,
  WorkflowPlugin,
} from "lib/graphql/plugins/authorization";
import IntegrationConfigRedactionPlugin from "lib/graphql/plugins/encryption/IntegrationConfigRedaction.plugin";
import IntegrationEncryptionPlugin from "lib/graphql/plugins/encryption/IntegrationEncryption.plugin";
import PublishEventPlugin from "lib/graphql/plugins/publishEvent.plugin";
import { DATABASE_URL, isDevEnv, isProdEnv } from "./env.config";

/** Authorization plugins that can be exported */
const authorizationPlugins = [
  DeadLetterEventPlugin,
  EventLogPlugin,
  EventRoutingRulePlugin,
  EventSchemaPlugin,
  EventSubscriptionPlugin,
  IntegrationPlugin,
  McpServerPlugin,
  NoRelationFiltersPlugin,
  OrgReadScopePlugin,
  OrganizationScopePlugin,
  PluginPlugin,
  ReferenceScopePlugin,
  WorkflowPlugin,
];

/** Encryption plugins for sensitive data */
const encryptionPlugins = [
  IntegrationEncryptionPlugin,
  IntegrationConfigRedactionPlugin,
];

/** Custom mutation plugins */
const mutationPlugins = [PublishEventPlugin];

/**
 * Tables whose auto-generated create/update/delete mutations are removed from
 * the GraphQL schema entirely. These are written only by the system (webhooks,
 * dispatch, reconcilers, OAuth flows, IDP sync) through the direct DB pool, and
 * were never meant to be mutable by an authenticated GraphQL caller. Leaving
 * them exposed let any signed-in user create/patch/delete internal plumbing
 * (event logs, saga/workflow runs, outbox, warden sync queue, OAuth tokens) and,
 * most dangerously, self-provision or escalate organization membership via
 * `user_organization`. Reads that should stay available (catalogs, run history)
 * are unaffected and remain organization-scoped by OrganizationScopePlugin.
 */
const MUTATION_LOCKED_TABLES = [
  "approval_request",
  "dead_letter_event",
  "event_log",
  "fn",
  "integration_definition",
  "oauth_state",
  "oauth_token",
  "plugin_marketplace",
  "plugin_usage",
  "rivet_graph",
  "saga_run",
  "saga_step_log",
  "subscription_delivery",
  "subscription_delivery_attempt",
  // Organization membership is synced from the IDP only; a user must never be
  // able to insert/patch/delete their own membership or role (owner escalation)
  "user_organization",
  "workflow_executor_config",
  "workflow_run",
  "workflow_step_log",
  "workflow_template",
  "workflow_version",
];

/**
 * Tables removed from the top-level Query surface as well as the mutation
 * surface. `user` carries PII and its lookups (`user`, `users`, `userByEmail`,
 * `userByIdentityProviderId`) are an account-enumeration vector; the User type
 * itself is retained so org-scoped relations (e.g. a workflow version's author)
 * still resolve. `outbox` and `warden_sync_queue` are internal plumbing whose
 * rows carry cross-tenant payloads and have no organization scoping, so they
 * must not be readable by ordinary callers.
 */
const READ_AND_MUTATION_LOCKED_TABLES = [
  "user",
  "outbox",
  "warden_sync_queue",
  // Suppressed recipient email addresses: PII with no organization scoping,
  // written and read only by the mail pipeline
  "email_suppression",
];

/**
 * Foreign keys whose backward (one-to-many) relation must not be exposed.
 *
 * A User is reachable from org-scoped rows (a workflow's author, a plugin's
 * author) and an integration definition is a shared catalog every caller can
 * read, but the rows hanging off them belong to many organizations. The root
 * reads are org scoped; these relations were not, so `plugin { author {
 * workflowsByCreatedBy } }` or `integrationDefinitions { integrationsByDefinitionId
 * { oauthTokens } }` would read other organizations' workflows, memberships,
 * integrations and OAuth token rows, and the matching relation filters could
 * probe them. Reach those through the scoped root fields
 */
const HIDDEN_BACKWARD_RELATIONS = [
  "integration_definition_id_integration_definition_id_fk",
  "plugin_author_id_user_id_fk",
  "user_organization_user_id_user_id_fk",
  "workflow_created_by_user_id_fk",
  "workflow_version_created_by_user_id_fk",
];

/** Behavior string that removes insert/update/delete mutations for a resource. */
const NO_MUTATIONS = ["-insert", "-update", "-delete"];

/**
 * Behavior string that additionally removes every root Query entry point,
 * including the Relay `<type>ById` node accessor (`-node` drops the type from
 * the Node interface, which is what generates that global-id lookup).
 */
const NO_MUTATIONS_NO_ROOT_QUERY = [
  ...NO_MUTATIONS,
  "-query:resource:single",
  "-query:resource:connection",
  "-query:resource:list",
  "-node",
];

/**
 * Smart tags that lock down the auto-generated schema surface.
 *
 * - `workflow_permission` is removed entirely (dual FKs to `user` cause naming
 *   conflicts; managed exclusively via REST)
 * - internal/system tables lose their mutation surface (and, for a few, their
 *   root-query surface)
 * - the encrypted OAuth token secrets are never selectable or filterable
 * - subscription target URLs and signing secrets never reach GraphQL
 */
const SmartTagsPlugin = makePgSmartTagsPlugin([
  {
    kind: "class",
    match: "public.workflow_permission",
    tags: { behavior: ["-*"] },
  },
  // Membership removal records only order Vortex's own membership copy
  // against cached claims (lib/auth/membershipMirror.ts)
  {
    kind: "class",
    match: "public.membership_removal",
    tags: { behavior: ["-*"] },
  },
  // Deleted accounts are recorded only by the identity webhook and read only
  // when a user would be created
  {
    kind: "class",
    match: "public.deleted_identity",
    tags: deletedIdentitySmartTags.class.deleted_identity.tags,
  },
  // Usage counters are billing plumbing written only by the run/invocation
  // admission path through the direct pool, never by a GraphQL caller
  {
    kind: "class",
    match: "public.usage_counter",
    tags: { behavior: ["-*"] },
  },
  ...MUTATION_LOCKED_TABLES.map((table) => ({
    kind: "class" as const,
    match: `public.${table}`,
    tags: { behavior: NO_MUTATIONS },
  })),
  ...READ_AND_MUTATION_LOCKED_TABLES.map((table) => ({
    kind: "class" as const,
    match: `public.${table}`,
    tags: { behavior: NO_MUTATIONS_NO_ROOT_QUERY },
  })),
  ...HIDDEN_BACKWARD_RELATIONS.map((constraint) => ({
    kind: "constraint" as const,
    match: constraint,
    tags: {
      behavior: [
        "-manyRelation:resource:connection",
        "-manyRelation:resource:list",
        // the relation filter (`some`/`every`/`none`/`Exist`) would still
        // probe the hidden rows
        "-filterBy",
      ],
    },
  })),
  // A row's organization is fixed at creation: no update mutation may move a
  // row to another org (moving a workflow or MCP server into the platform org
  // would grant it platform trust)
  {
    kind: "attribute" as const,
    match: "organization_id",
    tags: { behavior: ["-update"] },
  },
  // A row's primary key is fixed: patches cannot rename a row (the update
  // mutation's `rowId` argument still names the row to update)
  {
    kind: "attribute" as const,
    match: "id",
    tags: { behavior: ["-update"] },
  },
  // An in-flight OAuth state and its PKCE verifier let whoever holds them
  // finish the connection, so no member may read, filter or sort by them.
  // The table is already mutation-locked
  {
    kind: "attribute" as const,
    match: "public.oauth_state.state",
    tags: { behavior: ["-*"] },
  },
  {
    kind: "attribute" as const,
    match: "public.oauth_state.code_verifier",
    tags: { behavior: ["-*"] },
  },
  // An MCP server's environment and request headers carry its credentials.
  // Admins still set them on create and update, but nobody reads them back
  // through GraphQL (vortex-app never does)
  // An integration's config holds its credentials. It resolves to an empty
  // object (IntegrationConfigRedaction) and no filter, sort, grouping or
  // aggregate may test it
  {
    kind: "attribute" as const,
    match: "public.integration.config",
    tags: {
      behavior: ["-filterBy", "-orderBy", "-groupBy", "-aggregate"],
    },
  },
  {
    kind: "attribute" as const,
    match: "public.mcp_server.env",
    tags: {
      behavior: ["-select", "-filterBy", "-orderBy", "-groupBy", "-aggregate"],
    },
  },
  {
    kind: "attribute" as const,
    match: "public.mcp_server.headers",
    tags: {
      behavior: ["-select", "-filterBy", "-orderBy", "-groupBy", "-aggregate"],
    },
  },
  // Never expose the encrypted OAuth access/refresh tokens through GraphQL,
  // in output or in connection filters
  {
    kind: "attribute" as const,
    match: "public.oauth_token.access_token",
    tags: { behavior: ["-*"] },
  },
  {
    kind: "attribute" as const,
    match: "public.oauth_token.refresh_token",
    tags: { behavior: ["-*"] },
  },
  // A subscription's target URL can be a credential (chat incoming webhooks
  // embed their token) and is stored sealed; its signing secret is shown once,
  // at creation. Neither is selectable, filterable, or writable through
  // GraphQL: reads get `targetHint`, and writes go through the REST API, which
  // validates and seals the target
  {
    kind: "attribute" as const,
    match: "public.event_subscription.target_url",
    tags: { behavior: ["-*"] },
  },
  {
    kind: "attribute" as const,
    match: "public.event_subscription.hmac_secret",
    tags: { behavior: ["-*"] },
  },
  // The hint is derived from the target, so it is written with it, never on
  // its own
  {
    kind: "attribute" as const,
    match: "public.event_subscription.target_hint",
    tags: { behavior: ["-insert", "-update"] },
  },
  // A workflow's webhook secret triggers the workflow. Members read it to
  // show the webhook URL in the editor, but no filter, condition, ordering,
  // grouping or aggregate may test it, so it cannot be probed a value at a time
  {
    kind: "attribute" as const,
    match: "public.workflow.webhook_secret",
    tags: {
      behavior: ["-filterBy", "-orderBy", "-groupBy", "-aggregate"],
    },
  },
  // A row's author is the user who wrote it, never a value a caller picks:
  // pointing it at another user would read that user back through the
  // `author`/`user` relation
  {
    kind: "attribute" as const,
    match: "public.workflow.created_by",
    tags: { behavior: ["-insert", "-update"] },
  },
  {
    kind: "attribute" as const,
    match: "public.plugin.author_id",
    tags: { behavior: ["-insert", "-update"] },
  },
  // Created only through the REST API (target validation, sealing, and the
  // generated signing secret live there)
  {
    kind: "class" as const,
    match: "public.event_subscription",
    tags: { behavior: ["-insert"] },
  },
]);

/**
 * Base graphile preset (used for schema generation).
 * Does not include runtime-only plugins that have external dependencies.
 */
export const graphileBasePreset: GraphileConfig.Preset = {
  extends: [
    PostGraphileAmberPreset,
    PgSimplifyInflectionPreset,
    PostGraphileConnectionFilterPreset,
    PgAggregatesPreset,
  ],
  plugins: [
    SmartTagsPlugin,
    ...authorizationPlugins,
    ...encryptionPlugins,
    ...mutationPlugins,
  ],
  disablePlugins: ["PgIndexBehaviorsPlugin"],
  schema: {
    // Remove the Relay nodeId-based update/delete mutations globally
    // (`update<Type>ById` / `delete<Type>ById`). Only the primary-key variants
    // (`update<Type>` / `delete<Type>`) remain, and those are the ones the
    // per-entity authorization plugins wrap; the nodeId variants were an
    // unguarded parallel path into the same rows.
    defaultBehavior: "-nodeId:resource:update -nodeId:resource:delete",
    retryOnInitFail: isProdEnv,
    sortExport: true,
    pgForbidSetofFunctionsToReturnNull: true,
    jsonScalarAsString: false,
    connectionFilterAllowNullInput: true,
    connectionFilterAllowEmptyObjectInput: true,
  },
  pgServices: [makePgService({ connectionString: DATABASE_URL })],
  grafast: { explain: isDevEnv },
};
