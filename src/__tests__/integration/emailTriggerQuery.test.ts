/**
 * Inbound email loads only workflows that can have an email trigger, filtered
 * in SQL, instead of every workflow definition of every workspace. Paused
 * email workflows must still load, since they still claim their address.
 *
 * Needs Postgres with the migrations applied at `DATABASE_URL` (CI provides
 * one); skipped when none is reachable
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "lib/db/schema";
import { hasEmailTrigger } from "lib/email/emailTriggerWorkflows";

const { workflowTable } = schema;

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
      "DATABASE_URL not reachable, email trigger query tests skipped",
    );
    return false;
  } finally {
    await probe.end();
  }
})();

const pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
const db = drizzle({ client: pool, schema, casing: "snake_case" });

const ORG = `org-${randomUUID()}`;

const trigger = (trig: Record<string, unknown>) => ({
  steps: [
    { id: "trigger", type: "trigger", trigger: trig },
    { id: "next", type: "log" },
  ],
});

const fixtures: {
  name: string;
  definition: unknown;
  isActive: boolean;
  loaded: boolean;
}[] = [
  {
    name: "email, config address",
    definition: trigger({ type: "email", config: { address: "a@in.test" } }),
    isActive: true,
    loaded: true,
  },
  {
    name: "email, paused",
    definition: trigger({ type: "email", config: { address: "b@in.test" } }),
    isActive: false,
    loaded: true,
  },
  {
    name: "email, top-level address",
    definition: trigger({ type: "email", address: "c@in.test" }),
    isActive: true,
    loaded: true,
  },
  {
    name: "email, no address",
    definition: trigger({ type: "email" }),
    isActive: true,
    loaded: true,
  },
  {
    name: "cron",
    definition: trigger({ type: "cron", config: { schedule: "0 9 * * *" } }),
    isActive: true,
    loaded: false,
  },
  {
    name: "webhook",
    definition: trigger({ type: "webhook" }),
    isActive: true,
    loaded: false,
  },
  {
    name: "email type on a non-trigger step",
    definition: {
      steps: [
        { id: "trigger", type: "trigger", trigger: { type: "manual" } },
        { id: "send", type: "email", trigger: { type: "email" } },
      ],
    },
    isActive: true,
    loaded: false,
  },
  {
    name: "no steps",
    definition: { nodes: [], edges: [] },
    isActive: true,
    loaded: false,
  },
  {
    name: "steps not an array",
    definition: { steps: { type: "trigger", trigger: { type: "email" } } },
    isActive: true,
    loaded: false,
  },
];

const ids: Record<string, string> = {};

describe.skipIf(!databaseAvailable)("email trigger query", () => {
  beforeAll(async () => {
    await migrate(db, { migrationsFolder: "src/generated/drizzle" });

    const rows = await db
      .insert(workflowTable)
      .values(
        fixtures.map(({ name, definition, isActive }) => ({
          organizationId: ORG,
          name,
          definition,
          isActive,
        })),
      )
      .returning({ id: workflowTable.id, name: workflowTable.name });

    for (const row of rows) ids[row.name] = row.id;
  });

  afterAll(async () => {
    await db
      .delete(workflowTable)
      .where(inArray(workflowTable.id, Object.values(ids)));
    await pool.end();
  });

  test("loads email-triggered workflows, paused ones included, and nothing else", async () => {
    const rows = await db.query.workflowTable.findMany({
      where: and(
        hasEmailTrigger,
        inArray(workflowTable.id, Object.values(ids)),
      ),
      columns: { name: true },
    });

    expect(rows.map((row) => row.name).sort()).toEqual(
      fixtures
        .filter((fixture) => fixture.loaded)
        .map((fixture) => fixture.name)
        .sort(),
    );
  });
});
