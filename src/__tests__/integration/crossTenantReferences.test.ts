/**
 * Cross-tenant references through GraphQL, against a real database.
 *
 * A routing rule (or any writable row) must not be able to point at another
 * organization's row, and a row that already does must not read the other
 * organization's row back through a relation. The schema is built from the
 * production preset minus the Warden and plan-limit plugins, so each caller
 * acts as an admin of their own organization and only the tenant guards under
 * test decide.
 *
 * Needs Postgres with the migrations applied at `DATABASE_URL` (CI provides
 * one); skipped when none is reachable
 */

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";

// The publish path reaches for `eventsClient` through a dynamic
// `import("server")`; stub it so the server entry module never boots
mock.module("server", () => ({ eventsClient: null }));

import { and, desc, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { useGrafast } from "grafast/envelop";
import { createYoga } from "graphql-yoga";
import { Pool } from "pg";
import { makeSchema } from "postgraphile";
import { createWithPgClient } from "postgraphile/adaptors/pg";

import { graphileBasePreset } from "lib/config/graphile.config";
import * as schema from "lib/db/schema";
import {
  DeadLetterEventPlugin,
  EventLogPlugin,
  EventRoutingRulePlugin,
  EventSchemaPlugin,
  EventSubscriptionPlugin,
  IntegrationPlugin,
  McpServerPlugin,
  PluginPlugin,
  WorkflowPlugin,
} from "lib/graphql/plugins/authorization";
import {
  executePublishEvent,
  matchGlobPattern,
} from "lib/graphql/plugins/publishEvent.plugin";

import type { ExecutionResult } from "graphql";

const {
  eventRoutingRuleTable,
  integrationTable,
  mcpServerTable,
  userOrganizationTable,
  userTable,
  workflowRunTable,
  workflowTable,
} = schema;

const DATABASE_URL = process.env.DATABASE_URL ?? "";

/** Whether a migrated test database is reachable */
const databaseAvailable = await (async () => {
  const probe = new Pool({
    connectionString: DATABASE_URL,
    connectionTimeoutMillis: 2_000,
  });
  try {
    await probe.query("select 1");
    return true;
  } catch {
    console.warn(
      "DATABASE_URL not reachable, cross-tenant GraphQL tests skipped",
    );
    return false;
  } finally {
    await probe.end();
  }
})();

/** Warden membership and plan-limit checks, out of the way for these tests */
const WARDEN_PLUGINS = new Set<GraphileConfig.Plugin>([
  DeadLetterEventPlugin,
  EventLogPlugin,
  EventRoutingRulePlugin,
  EventSchemaPlugin,
  EventSubscriptionPlugin,
  IntegrationPlugin,
  McpServerPlugin,
  PluginPlugin,
  WorkflowPlugin,
]);

const ORG_ATTACKER = `org-attacker-${randomUUID()}`;
const ORG_VICTIM = `org-victim-${randomUUID()}`;
const VICTIM_SECRET = `victim-secret-${randomUUID()}`;
const VICTIM_EMAIL = `victim-${randomUUID()}@example.test`;

const attacker = { id: randomUUID(), identityProviderId: randomUUID() };
const victimUserId = randomUUID();

const pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
const db = drizzle({ client: pool, schema, casing: "snake_case" });

let execute: (
  query: string,
  variables?: Record<string, unknown>,
) => Promise<ExecutionResult>;
let releaseSchema: (() => Promise<void>) | undefined;

const ids = {
  attackerWorkflow: "",
  victimWorkflow: "",
  victimRun: "",
  attackerRule: "",
  linkedRule: "",
  victimMcpServer: "",
  attackerIntegration: "",
};

describe.skipIf(!databaseAvailable)("cross-tenant references", () => {
  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "src/generated/drizzle" });

    const preset: GraphileConfig.Preset = {
      ...graphileBasePreset,
      plugins: (graphileBasePreset.plugins ?? []).filter(
        (plugin) => !WARDEN_PLUGINS.has(plugin),
      ),
    };
    const { schema: graphqlSchema, resolvedPreset } = await makeSchema(preset);
    releaseSchema = async () => {
      for (const service of resolvedPreset.pgServices ?? []) {
        await service.release?.();
      }
    };

    const withPgClient = createWithPgClient({ pool });
    const yoga = createYoga({
      schema: graphqlSchema as never,
      context: () => ({
        db,
        observer: attacker,
        organizationIds: [ORG_ATTACKER],
        pgSettings: { "app.organization_ids": `{${ORG_ATTACKER}}` },
        requestId: "test",
        withPgClient,
      }),
      maskedErrors: false,
      plugins: [useGrafast()],
    });
    execute = async (query, variables) => {
      const response = await yoga.fetch("http://localhost/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables }),
      });
      return (await response.json()) as ExecutionResult;
    };

    await db.insert(userTable).values([
      {
        id: attacker.id,
        identityProviderId: attacker.identityProviderId,
        email: `attacker-${randomUUID()}@example.test`,
        name: "Attacker",
      },
      {
        id: victimUserId,
        identityProviderId: randomUUID(),
        email: VICTIM_EMAIL,
        name: "Victim",
      },
    ]);
    await db.insert(userOrganizationTable).values([
      {
        userId: attacker.id,
        organizationId: ORG_ATTACKER,
        slug: ORG_ATTACKER,
        role: "admin",
      },
      {
        userId: victimUserId,
        organizationId: ORG_VICTIM,
        slug: ORG_VICTIM,
        role: "owner",
      },
    ]);

    const [attackerWorkflow, victimWorkflow] = await db
      .insert(workflowTable)
      .values([
        {
          organizationId: ORG_ATTACKER,
          name: "attacker workflow",
          definition: {},
          webhookSecret: `attacker-secret-${randomUUID()}`,
        },
        {
          organizationId: ORG_VICTIM,
          name: "victim workflow",
          definition: {},
          webhookSecret: VICTIM_SECRET,
          createdBy: victimUserId,
        },
      ])
      .returning({ id: workflowTable.id });
    ids.attackerWorkflow = attackerWorkflow!.id;
    ids.victimWorkflow = victimWorkflow!.id;

    const [victimRun] = await db
      .insert(workflowRunTable)
      .values({
        workflowId: ids.victimWorkflow,
        engineWorkflowId: "engine",
        engineRunId: "run",
      })
      .returning({ id: workflowRunTable.id });
    ids.victimRun = victimRun!.id;

    // A rule of the attacker's own, and one already linked across tenants
    // (as a rule written before the guard would be)
    const [attackerRule, linkedRule] = await db
      .insert(eventRoutingRuleTable)
      .values([
        {
          organizationId: ORG_ATTACKER,
          workflowId: ids.attackerWorkflow,
          typePattern: "own.*",
        },
        {
          organizationId: ORG_ATTACKER,
          workflowId: ids.victimWorkflow,
          typePattern: "linked.*",
        },
      ])
      .returning({ id: eventRoutingRuleTable.id });
    ids.attackerRule = attackerRule!.id;
    ids.linkedRule = linkedRule!.id;

    const [victimMcpServer] = await db
      .insert(mcpServerTable)
      .values({ organizationId: ORG_VICTIM, name: "victim mcp" })
      .returning({ id: mcpServerTable.id });
    ids.victimMcpServer = victimMcpServer!.id;

    const [attackerIntegration] = await db
      .insert(integrationTable)
      .values({
        organizationId: ORG_ATTACKER,
        type: `test-${randomUUID()}`,
        name: "attacker integration",
      })
      .returning({ id: integrationTable.id });
    ids.attackerIntegration = attackerIntegration!.id;

    // Rows already linked across tenants, as written before the guard
    await db.insert(integrationTable).values({
      organizationId: ORG_ATTACKER,
      type: `linked-${randomUUID()}`,
      name: "linked integration",
      mcpServerId: ids.victimMcpServer,
    });
    await db.insert(workflowTable).values({
      organizationId: ORG_ATTACKER,
      name: "credited to the victim",
      definition: {},
      createdBy: victimUserId,
    });
  });

  afterAll(async () => {
    const orgs = [ORG_ATTACKER, ORG_VICTIM];
    await db
      .delete(eventRoutingRuleTable)
      .where(inArray(eventRoutingRuleTable.organizationId, orgs));
    await db
      .delete(integrationTable)
      .where(inArray(integrationTable.organizationId, orgs));
    await db
      .delete(mcpServerTable)
      .where(inArray(mcpServerTable.organizationId, orgs));
    await db
      .delete(workflowTable)
      .where(inArray(workflowTable.organizationId, orgs));
    await db
      .delete(userOrganizationTable)
      .where(inArray(userOrganizationTable.organizationId, orgs));
    await db
      .delete(userTable)
      .where(inArray(userTable.id, [attacker.id, victimUserId]));
    await releaseSchema?.();
    await pool.end();
  });

  /** The serialized response never carries the victim's secret or email */
  const expectNoVictimData = (result: ExecutionResult) => {
    const body = JSON.stringify(result);
    expect(body).not.toContain(VICTIM_SECRET);
    expect(body).not.toContain(VICTIM_EMAIL);
    expect(body).not.toContain(ids.victimWorkflow);
  };

  describe("writes", () => {
    test("a rule cannot be created against another organization's workflow", async () => {
      const result = await execute(
        `mutation ($workflowId: UUID!) {
          createEventRoutingRule(input: { eventRoutingRule: {
            organizationId: "${ORG_ATTACKER}", workflowId: $workflowId, typePattern: "steal.*"
          } }) { eventRoutingRule { rowId } }
        }`,
        { workflowId: ids.victimWorkflow },
      );

      expect(result.errors?.[0]?.message).toBe("Workflow not found");
      const rows = await db
        .select()
        .from(eventRoutingRuleTable)
        .where(eq(eventRoutingRuleTable.typePattern, "steal.*"));
      expect(rows).toHaveLength(0);
    });

    // The harness drops the Warden checks, as a Warden answer cached from
    // before the caller left the victim's organization would still allow the
    // write. The caller's session no longer lists that organization, so the
    // reference guard must refuse rather than defer to Warden
    test("a rule cannot be created in an organization outside the caller's session", async () => {
      const result = await execute(
        `mutation ($workflowId: UUID!) {
          createEventRoutingRule(input: { eventRoutingRule: {
            organizationId: "${ORG_VICTIM}", workflowId: $workflowId, typePattern: "stale.*"
          } }) { eventRoutingRule { rowId } }
        }`,
        { workflowId: ids.attackerWorkflow },
      );

      expect(result.errors?.[0]?.message).toBe("Unauthorized");
      const rows = await db
        .select()
        .from(eventRoutingRuleTable)
        .where(eq(eventRoutingRuleTable.typePattern, "stale.*"));
      expect(rows).toHaveLength(0);
    });

    test("a rule outside the caller's session cannot be pointed at their workflow", async () => {
      const [victimRule] = await db
        .insert(eventRoutingRuleTable)
        .values({
          organizationId: ORG_VICTIM,
          workflowId: ids.victimWorkflow,
          typePattern: "victim.*",
        })
        .returning({ id: eventRoutingRuleTable.id });

      const result = await execute(
        `mutation ($rowId: UUID!, $workflowId: UUID!) {
          updateEventRoutingRule(input: { rowId: $rowId, patch: { workflowId: $workflowId } }) {
            eventRoutingRule { rowId }
          }
        }`,
        { rowId: victimRule!.id, workflowId: ids.attackerWorkflow },
      );

      expect(result.errors?.[0]?.message).toBe("Unauthorized");
      const [stored] = await db
        .select({ workflowId: eventRoutingRuleTable.workflowId })
        .from(eventRoutingRuleTable)
        .where(eq(eventRoutingRuleTable.id, victimRule!.id));
      expect(stored?.workflowId).toBe(ids.victimWorkflow);
    });

    test("a rule cannot be moved onto another organization's workflow", async () => {
      const result = await execute(
        `mutation ($rowId: UUID!, $workflowId: UUID!) {
          updateEventRoutingRule(input: { rowId: $rowId, patch: { workflowId: $workflowId } }) {
            eventRoutingRule { rowId }
          }
        }`,
        { rowId: ids.attackerRule, workflowId: ids.victimWorkflow },
      );

      expect(result.errors?.[0]?.message).toBe("Workflow not found");
      const [rule] = await db
        .select({ workflowId: eventRoutingRuleTable.workflowId })
        .from(eventRoutingRuleTable)
        .where(eq(eventRoutingRuleTable.id, ids.attackerRule));
      expect(rule?.workflowId).toBe(ids.attackerWorkflow);
    });

    test("a rule can still target the organization's own workflow", async () => {
      const result = await execute(
        `mutation ($workflowId: UUID!) {
          createEventRoutingRule(input: { eventRoutingRule: {
            organizationId: "${ORG_ATTACKER}", workflowId: $workflowId, typePattern: "own.created"
          } }) { eventRoutingRule { rowId workflow { rowId } } }
        }`,
        { workflowId: ids.attackerWorkflow },
      );

      expect(result.errors).toBeUndefined();
      expect(JSON.stringify(result.data)).toContain(ids.attackerWorkflow);
    });

    test("an integration cannot be linked to another organization's MCP server", async () => {
      const result = await execute(
        `mutation ($rowId: UUID!, $mcpServerId: UUID!) {
          updateIntegration(input: { rowId: $rowId, patch: { mcpServerId: $mcpServerId } }) {
            integration { rowId }
          }
        }`,
        { rowId: ids.attackerIntegration, mcpServerId: ids.victimMcpServer },
      );

      expect(result.errors?.[0]?.message).toBe("MCP server not found");
      const [integration] = await db
        .select({ mcpServerId: integrationTable.mcpServerId })
        .from(integrationTable)
        .where(eq(integrationTable.id, ids.attackerIntegration));
      expect(integration?.mcpServerId).toBeNull();
    });
  });

  describe("reads through relations", () => {
    test("an integration linked to another organization's MCP server reads it as null", async () => {
      const result = await execute(
        "{ integrations { nodes { mcpServerId mcpServer { rowId name } } } }",
      );

      expect(result.errors).toBeUndefined();
      const nodes = (
        result.data as {
          integrations: {
            nodes: { mcpServerId: string | null; mcpServer: unknown }[];
          };
        }
      ).integrations.nodes;
      const linked = nodes.find(
        (node) => node.mcpServerId === ids.victimMcpServer,
      );
      expect(linked).toBeDefined();
      expect(linked?.mcpServer).toBeNull();
      expect(JSON.stringify(result)).not.toContain("victim mcp");
    });

    test("a user outside the caller's organizations reads as null", async () => {
      const result = await execute(
        "{ workflows { nodes { name user { email } } } }",
      );

      expect(result.errors).toBeUndefined();
      expectNoVictimData(result);
      const credited = (
        result.data as {
          workflows: { nodes: { name: string; user: unknown }[] };
        }
      ).workflows.nodes.find((node) => node.name === "credited to the victim");
      expect(credited).toBeDefined();
      expect(credited?.user).toBeNull();
    });

    test("a rule linked to another organization's workflow reads it as null", async () => {
      const result = await execute(`{
        eventRoutingRules { nodes { rowId workflow { rowId name webhookSecret } } }
      }`);

      expect(result.errors).toBeUndefined();
      const nodes = (
        result.data as {
          eventRoutingRules: {
            nodes: { rowId: string; workflow: unknown }[];
          };
        }
      ).eventRoutingRules.nodes;
      const linked = nodes.find((node) => node.rowId === ids.linkedRule);
      expect(linked).toBeDefined();
      expect(linked?.workflow).toBeNull();
      expectNoVictimData(result);
    });

    test("another organization's workflow is unreachable by id, node and run", async () => {
      const nodeId = Buffer.from(
        JSON.stringify(["Workflow", ids.victimWorkflow]),
      ).toString("base64");

      for (const query of [
        `{ workflow(rowId: "${ids.victimWorkflow}") { webhookSecret } }`,
        `{ node(id: "${nodeId}") { ... on Workflow { webhookSecret } } }`,
        `{ workflowRun(rowId: "${ids.victimRun}") { workflow { webhookSecret } } }`,
        `{ workflowRuns { nodes { workflow { webhookSecret user { email } } } } }`,
      ]) {
        expectNoVictimData(await execute(query));
      }
    });

    test("the victim's workflow is not counted in the attacker's rules", async () => {
      const result = await execute(`{
        eventRoutingRules { totalCount nodes { workflow { rowId } } }
        workflows { totalCount }
      }`);

      expect(result.errors).toBeUndefined();
      expectNoVictimData(result);
      expect(
        (result.data as { workflows: { totalCount: number } }).workflows
          .totalCount,
      ).toBe(2);
    });
  });

  describe("event routing", () => {
    test("an event never dispatches into another organization's workflow", async () => {
      const pushed: unknown[] = [];

      const result = await executePublishEvent(
        {
          organizationId: ORG_ATTACKER,
          type: "linked.fired",
          subject: null,
          data: {},
          idempotencyKey: null,
          correlationId: null,
        },
        attacker as never,
        [ORG_ATTACKER],
        db as never,
        true,
        (async (_name: string, payload: unknown) => {
          pushed.push(payload);
        }) as never,
        randomUUID,
        matchGlobPattern,
        and,
        eq,
        desc,
        eventRoutingRuleTable,
        workflowTable,
        workflowRunTable,
      );

      expect(result.workflowsTriggered).toHaveLength(0);
      expect(pushed).toHaveLength(0);
      const victimRuns = await db
        .select({ id: workflowRunTable.id })
        .from(workflowRunTable)
        .where(eq(workflowRunTable.workflowId, ids.victimWorkflow));
      expect(victimRuns).toHaveLength(1);
    });
  });

  describe("integration credentials", () => {
    test("an integration's stored config is never returned", async () => {
      const sealed = `sealed-credentials-${randomUUID()}`;
      await db
        .update(integrationTable)
        .set({ config: { sealed } })
        .where(eq(integrationTable.id, ids.attackerIntegration));

      const result = await execute(
        `query ($rowId: UUID!) {
          integration(rowId: $rowId) { rowId config }
          integrations { nodes { rowId config } }
        }`,
        { rowId: ids.attackerIntegration },
      );

      expect(result.errors).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(sealed);
      expect(
        (result.data?.integration as { config?: unknown } | null)?.config,
      ).toEqual({});
    });
  });

  describe("webhook secrets", () => {
    test("cannot be filtered, matched or sorted on", async () => {
      for (const query of [
        `{ workflows(filter: { webhookSecret: { startsWith: "v" } }) { totalCount } }`,
        `{ workflows(condition: { webhookSecret: "${VICTIM_SECRET}" }) { totalCount } }`,
        "{ workflows(orderBy: WEBHOOK_SECRET_ASC) { totalCount } }",
        "{ workflows { aggregates { distinctCount { webhookSecret } } } }",
      ]) {
        const result = await execute(query);
        expect(result.errors?.length ?? 0).toBeGreaterThan(0);
        expect(result.data ?? null).toBeNull();
      }
    });

    test("relations cannot be filtered on", async () => {
      const result = await execute(
        `{ eventRoutingRules(filter: { workflow: { webhookSecret: { equalTo: "${VICTIM_SECRET}" } } }) { totalCount } }`,
      );

      expect(result.errors?.length ?? 0).toBeGreaterThan(0);
    });
  });
});
