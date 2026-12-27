import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  assertSchemaSurface,
  findTableReadFields,
  listRootFields,
  loadSchema,
} from "@omnidotdev/providers/graphql-surface";
import { getTableName, is } from "drizzle-orm";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";

import * as dbSchema from "lib/db/schema";
import { ORG_SCOPED_QUERY_FIELDS } from "lib/graphql/plugins/authorization/OrganizationScope.plugin";
import {
  CATALOG_TABLES,
  ORG_READ_SCOPED_TABLES,
} from "lib/graphql/plugins/authorization/OrgReadScope.plugin";
import { GUARDED_REFERENCE_FIELDS } from "lib/graphql/plugins/authorization/ReferenceScope.plugin";

import type { SchemaSurfacePolicy } from "@omnidotdev/providers/graphql-surface";

/**
 * Reviewed GraphQL surface.
 *
 * Every root read is wrapped by OrganizationScopePlugin (rows of the caller's
 * organizations, public event schemas) except the shared catalogs listed
 * below. Generated mutations exist only for the entities whose authorization
 * plugin wraps them; internal tables are mutation-locked or removed. The whole
 * API requires authentication
 */
const ADMIN = "org admin+ via the entity's authorization plugin (wrapPlans)";

const schema = loadSchema(
  join(import.meta.dir, "../generated/graphql/schema.graphql"),
);

const scopedReads = Object.fromEntries(
  listRootFields(schema)
    .Query.filter((field) => ORG_SCOPED_QUERY_FIELDS.has(field))
    .map((field) => [
      field,
      "caller's organizations via OrganizationScopePlugin",
    ]),
);

const CATALOG = "shared catalog with no organization data (signed-in)";

/** Every table in the database schema */
const TABLES = (Object.values(dbSchema) as unknown[]).filter(
  (value): value is PgTable => is(value, PgTable),
);

const camelCase = (name: string) =>
  name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());

/** GraphQL type name of a table (simplified inflection) */
const typeNameOf = (table: string) =>
  camelCase(table).replace(/^./, (letter) => letter.toUpperCase());

const fieldsOf = (type: string) =>
  Object.keys(
    (
      schema.getType(type) as { getFields?: () => object } | undefined
    )?.getFields?.() ?? {},
  );

/**
 * Writable columns that hold a tenant row's id without a database foreign key
 * (`entity`, GraphQL field). Reviewed by hand because the foreign key walk
 * cannot find them
 */
const UNCONSTRAINED_TENANT_REFERENCES: readonly (readonly [string, string])[] =
  [["EventSchema", "previousVersionId"]];

/** Writable id fields that point at a shared catalog, never a tenant row */
const CATALOG_REFERENCE_FIELDS = new Set(["definitionId"]);

const POLICY: SchemaSurfacePolicy = {
  Query: {
    ...scopedReads,
    id: "Relay node id of the root query (no data)",
    pluginMarketplace: CATALOG,
    pluginMarketplaceById: CATALOG,
    pluginMarketplaces: CATALOG,
    workflowTemplate: CATALOG,
    workflowTemplateById: CATALOG,
    workflowTemplates: CATALOG,
    integrationDefinition: CATALOG,
    integrationDefinitionById: CATALOG,
    integrationDefinitions: CATALOG,
  },
  Mutation: {
    ...Object.fromEntries(
      [
        "EventRoutingRule",
        "McpServer",
        "EventSchema",
        "Integration",
        "Plugin",
      ].flatMap((entity) =>
        ["create", "update", "delete"].map((op) => [`${op}${entity}`, ADMIN]),
      ),
    ),
    // Created through the REST API only, which validates and seals the target
    updateEventSubscription: ADMIN,
    deleteEventSubscription: ADMIN,
    createWorkflow: "any member of the target organization (plan limit)",
    updateWorkflow: "org admin or a per-workflow editor grant",
    deleteWorkflow: "org admin or a per-workflow editor grant",
    publishEvent: "member of the event's organization",
  },
};

describe("GraphQL schema surface", () => {
  test("matches the reviewed policy", () => {
    assertSchemaSurface(schema, POLICY);
  });

  test("every table read outside the catalogs is organization scoped", () => {
    for (const field of findTableReadFields(schema)) {
      if (POLICY.Query?.[field] === CATALOG) continue;
      expect(ORG_SCOPED_QUERY_FIELDS).toContain(field);
    }
  });

  test("internal tables are not readable", () => {
    for (const type of [
      "WardenSyncQueue",
      "EmailSuppression",
      "Outbox",
      "DeletedIdentity",
    ]) {
      expect(schema.getType(type)).toBeUndefined();
    }
  });

  test("subscription target URLs and signing secrets never reach GraphQL", () => {
    for (const type of [
      "EventSubscription",
      "EventSubscriptionFilter",
      "EventSubscriptionCondition",
      "EventSubscriptionPatch",
    ]) {
      expect(fieldsOf(type)).not.toContain("targetUrl");
      expect(fieldsOf(type)).not.toContain("hmacSecret");
    }
    expect(fieldsOf("EventSubscription")).toContain("targetHint");
    expect(fieldsOf("EventSubscriptionPatch")).not.toContain("targetHint");
    expect(schema.getType("EventSubscriptionInput")).toBeUndefined();
  });

  test("catalog and user rows do not reach other organizations' rows", () => {
    // A plugin's author or a workflow's creator must not list that user's
    // rows in other organizations; a shared integration definition must not
    // list every organization's integrations (and their OAuth tokens)
    for (const field of [
      "authoredPlugins",
      "userOrganizations",
      "workflowsByCreatedBy",
      "workflowVersionsByCreatedBy",
    ]) {
      expect(fieldsOf("User")).not.toContain(field);
    }
    expect(fieldsOf("IntegrationDefinition")).not.toContain(
      "integrationsByDefinitionId",
    );
    expect(fieldsOf("UserFilter")).not.toContain("workflowsByCreatedBy");
    expect(fieldsOf("IntegrationDefinitionFilter")).not.toContain(
      "integrationsByDefinitionId",
    );
  });

  test("every table GraphQL exposes is read scoped or a shared catalog", () => {
    for (const table of TABLES) {
      if (!schema.getType(typeNameOf(getTableName(table)))) continue;

      const name = getTableName(table);
      expect(
        ORG_READ_SCOPED_TABLES.has(name) || CATALOG_TABLES.has(name),
        `${name} has no read rule`,
      ).toBe(true);
    }
  });

  test("no filter reaches through a relation", () => {
    const tableFilters = new Set(
      TABLES.map((table) => `${typeNameOf(getTableName(table))}Filter`),
    );

    for (const type of Object.values(schema.getTypeMap())) {
      expect(type.name).not.toMatch(/ToMany.*Filter$/);
      if (!tableFilters.has(type.name)) continue;

      for (const [field, spec] of Object.entries(
        (
          type as { getFields: () => Record<string, { type: unknown }> }
        ).getFields(),
      )) {
        if (["and", "or", "not"].includes(field)) continue;
        expect(
          tableFilters.has(String(spec.type)),
          `${type.name}.${field} filters through a relation`,
        ).toBe(false);
        expect(field).not.toMatch(/Exist$/);
      }
    }
  });

  test("no list is ordered by a relation's aggregates", () => {
    // `INTEGRATIONS_BY_DEFINITION_ID_COUNT_DESC` would count other tenants'
    // rows from a shared catalog, and cursors carry the sort values
    for (const type of Object.values(schema.getTypeMap())) {
      if (!type.name.endsWith("OrderBy")) continue;

      const values =
        (type as { getValues?: () => { name: string }[] }).getValues?.() ?? [];
      for (const { name } of values) {
        expect(name).not.toMatch(/_BY_.*_(COUNT|SUM|MIN|MAX|AVERAGE)/);
        expect(name).not.toMatch(/^[A-Z_]+S_(COUNT|DISTINCT_COUNT)_/);
      }
    }
  });

  test("tenant references without a database foreign key are reference checked", () => {
    // The foreign key walk below cannot see these columns, so they are listed
    // by hand. A new id column that points at a tenant row without a foreign
    // key belongs here, and the next test fails until it is listed or exempted
    for (const [entity, field] of UNCONSTRAINED_TENANT_REFERENCES) {
      for (const suffix of ["Input", "Patch"]) {
        const inputType = `${entity}${suffix}`;
        if (!fieldsOf(inputType).includes(field)) continue;

        expect(
          GUARDED_REFERENCE_FIELDS[inputType]?.has(field) ?? false,
          `${inputType}.${field} references a tenant row unchecked`,
        ).toBe(true);
      }
    }
  });

  test("every writable id field is reviewed", () => {
    // Any `...Id` a create or update accepts must be reference checked, point
    // at a shared catalog, or be one of the row's own keys
    for (const type of Object.values(schema.getTypeMap())) {
      if (!/^[A-Z]\w*(Input|Patch)$/.test(type.name)) continue;
      if (/^(Create|Update|Delete)\w*Input$/.test(type.name)) continue;
      if (type.name === "PublishEventInput") continue;

      for (const field of fieldsOf(type.name)) {
        if (!field.endsWith("Id")) continue;

        const reviewed =
          field === "rowId" ||
          field === "organizationId" ||
          CATALOG_REFERENCE_FIELDS.has(field) ||
          (GUARDED_REFERENCE_FIELDS[type.name]?.has(field) ?? false);

        expect(reviewed, `${type.name}.${field} is not reviewed`).toBe(true);
      }
    }
  });

  test("patches cannot change a row's primary key", () => {
    for (const type of Object.values(schema.getTypeMap())) {
      if (!type.name.endsWith("Patch")) continue;
      expect(fieldsOf(type.name), type.name).not.toContain("rowId");
    }
  });

  test("OAuth flow secrets are never readable", () => {
    for (const field of ["state", "codeVerifier"]) {
      for (const type of [
        "OauthState",
        "OauthStateFilter",
        "OauthStateCondition",
        "OauthStateDistinctCountAggregates",
      ]) {
        expect(fieldsOf(type), `${type}.${field}`).not.toContain(field);
      }
    }
    for (const type of ["OauthStateOrderBy", "OauthStateGroupBy"]) {
      const values = (
        schema.getType(type) as { getValues?: () => { name: string }[] }
      )
        ?.getValues?.()
        .map((value) => value.name);
      expect(
        values?.some((value) => /(^|_)(STATE|CODE_VERIFIER)(_|$)/.test(value)),
      ).toBe(false);
    }
  });

  test("integration config cannot be filtered, matched, sorted or aggregated", () => {
    for (const type of [
      "IntegrationFilter",
      "IntegrationCondition",
      "IntegrationDistinctCountAggregates",
    ]) {
      expect(fieldsOf(type), type).not.toContain("config");
    }
    for (const type of ["IntegrationOrderBy", "IntegrationGroupBy"]) {
      const values = (
        schema.getType(type) as { getValues?: () => { name: string }[] }
      )
        ?.getValues?.()
        .map((value) => value.name);
      expect(values?.some((value) => /(^|_)CONFIG(_|$)/.test(value))).toBe(
        false,
      );
    }
  });

  test("MCP server credentials are writable but never read back", () => {
    for (const field of ["env", "headers"]) {
      for (const type of [
        "McpServer",
        "McpServerFilter",
        "McpServerCondition",
        "McpServerDistinctCountAggregates",
      ]) {
        expect(fieldsOf(type), `${type}.${field}`).not.toContain(field);
      }
      expect(fieldsOf("McpServerInput")).toContain(field);
      expect(fieldsOf("McpServerPatch")).toContain(field);
    }
    for (const type of ["McpServerOrderBy", "McpServerGroupBy"]) {
      const values = (
        schema.getType(type) as { getValues?: () => { name: string }[] }
      )
        ?.getValues?.()
        .map((value) => value.name);
      expect(
        values?.some((value) => /(^|_)(ENV|HEADERS)(_|$)/.test(value)),
      ).toBe(false);
    }
  });

  test("webhook secrets cannot be filtered, matched, sorted or aggregated", () => {
    for (const type of [
      "WorkflowFilter",
      "WorkflowCondition",
      "WorkflowDistinctCountAggregates",
    ]) {
      expect(fieldsOf(type)).not.toContain("webhookSecret");
    }
    for (const type of ["WorkflowOrderBy", "WorkflowGroupBy"]) {
      const values = (
        schema.getType(type) as { getValues?: () => { name: string }[] }
      )
        ?.getValues?.()
        .map((value) => value.name);
      expect(values?.some((value) => value.includes("WEBHOOK_SECRET"))).toBe(
        false,
      );
    }
    // Members read it to show the workflow's webhook URL
    expect(fieldsOf("Workflow")).toContain("webhookSecret");
  });

  test("authors are never written through GraphQL", () => {
    for (const type of ["WorkflowInput", "WorkflowPatch"]) {
      expect(fieldsOf(type)).not.toContain("createdBy");
    }
    for (const type of ["PluginInput", "PluginPatch"]) {
      expect(fieldsOf(type)).not.toContain("authorId");
    }
  });

  test("every writable foreign id into a tenant table is reference checked", () => {
    for (const table of TABLES) {
      const { name, foreignKeys } = getTableConfig(table);

      for (const foreignKey of foreignKeys) {
        const reference = foreignKey.reference();
        const target = getTableName(reference.foreignTable);
        if (CATALOG_TABLES.has(target)) continue;

        for (const column of reference.columns) {
          const field = camelCase(column.name);

          for (const suffix of ["Input", "Patch"]) {
            const inputType = `${typeNameOf(name)}${suffix}`;
            if (!fieldsOf(inputType).includes(field)) continue;

            expect(
              GUARDED_REFERENCE_FIELDS[inputType]?.has(field) ?? false,
              `${inputType}.${field} references ${target} unchecked`,
            ).toBe(true);
          }
        }
      }
    }
  });
});
