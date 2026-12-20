/**
 * Inbound email through the real webhook route, against a real database.
 *
 * Address ownership is decided across every workflow, paused ones included:
 * pausing a workspace's workflow must not hand its address to another
 * workspace whose trigger names the same address. A run row is written for
 * each workflow the mail is delivered to, so the runs show who received it.
 *
 * Needs Postgres with the migrations applied at `DATABASE_URL` (CI provides
 * one); skipped when none is reachable
 */

import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";

const SECRET = `email-secret-${randomUUID()}`;

const realEnvConfig = await import("lib/config/env.config");
mock.module("lib/config/env.config", () => ({
  ...realEnvConfig,
  EMAIL_WEBHOOK_SECRET: SECRET,
}));
// The handler persists each message through the server's events client;
// without one it skips that, so the server itself never starts here
mock.module("server", () => ({ eventsClient: null }));

import { inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "lib/db/schema";

const { workflowRunTable, workflowTable } = schema;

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
    console.warn("DATABASE_URL not reachable, inbound email tests skipped");
    return false;
  } finally {
    await probe.end();
  }
})();

const pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
const db = drizzle({ client: pool, schema, casing: "snake_case" });

const ORG_OWNER = `org-owner-${randomUUID()}`;
const ORG_OTHER = `org-other-${randomUUID()}`;
const CONTESTED = `invoices-${randomUUID().slice(0, 8)}@inbound.test`;
const SOLE = `orders-${randomUUID().slice(0, 8)}@inbound.test`;

const workflowIds: Record<string, string> = {};

const emailDefinition = (address: string) => ({
  steps: [
    {
      id: "trigger",
      type: "trigger",
      trigger: { type: "email", config: { address } },
    },
    { id: "next", type: "log" },
  ],
});

const runsFor = (workflowId: string) =>
  db
    .select({ id: workflowRunTable.id })
    .from(workflowRunTable)
    .where(inArray(workflowRunTable.workflowId, [workflowId]));

const deliver = async (to: string) => {
  const { default: webhooks } = await import("webhooks");

  return webhooks.handle(
    new Request(`http://localhost/webhooks/email/${SECRET}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        from: "billing@vendor.test",
        to,
        subject: "Invoice 42",
        text: "private invoice",
      }),
    }),
  );
};

describe.skipIf(!databaseAvailable)("inbound email address ownership", () => {
  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "src/generated/drizzle" });

    const rows = await db
      .insert(workflowTable)
      .values([
        {
          organizationId: ORG_OWNER,
          name: "paused owner",
          definition: emailDefinition(CONTESTED),
          isActive: false,
        },
        {
          organizationId: ORG_OTHER,
          name: "same address, other workspace",
          definition: emailDefinition(CONTESTED),
          isActive: true,
        },
        {
          organizationId: ORG_OWNER,
          name: "sole owner",
          definition: emailDefinition(SOLE),
          isActive: true,
        },
      ])
      .returning({ id: workflowTable.id, name: workflowTable.name });

    for (const row of rows) workflowIds[row.name] = row.id;
  });

  afterAll(async () => {
    const ids = Object.values(workflowIds);
    await db
      .delete(workflowRunTable)
      .where(inArray(workflowRunTable.workflowId, ids));
    await db.delete(workflowTable).where(inArray(workflowTable.id, ids));
    await pool.end();
  });

  test("a paused owner's address is not handed to another workspace", async () => {
    const response = await deliver(CONTESTED);

    expect(response.status).toBe(200);
    expect(
      await runsFor(workflowIds["same address, other workspace"] as string),
    ).toHaveLength(0);
    expect(await runsFor(workflowIds["paused owner"] as string)).toHaveLength(
      0,
    );
  });

  test("an address one workspace names alone reaches its active workflow", async () => {
    const response = await deliver(SOLE);

    expect(response.status).toBe(200);
    expect(await runsFor(workflowIds["sole owner"] as string)).toHaveLength(1);
  });
});
