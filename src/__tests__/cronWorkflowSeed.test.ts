/**
 * Seeded system cron workflows: no credential in a stored definition, and
 * retired workflows removed.
 *
 * catalog-sync interpolated the service principal's secret into its definition
 * at seed time. The definition sat in the database, went to the engine with
 * every run, and every failed run copied it into the run history. These tests
 * assert no seeded definition carries a credential, and that the retired
 * workflow is deleted for the platform organization only
 */

import { describe, expect, it } from "bun:test";

import { PgDialect } from "drizzle-orm/pg-core";

import seedCronWorkflows, {
  RETIRED_CRON_WORKFLOWS,
  cronWorkflows,
} from "lib/db/seeds/cronWorkflows.seed";

import type { SQL } from "drizzle-orm";

const PLATFORM_ORG = "33880602-cf32-4d8d-8db3-a4a9994c5d45";

/** Values of every secret-named env var the suite runs with */
const envSecretValues = () =>
  Object.entries(process.env)
    .filter(
      ([name, value]) =>
        /(SECRET|KEY|TOKEN|PASSWORD)/.test(name) &&
        typeof value === "string" &&
        value.length >= 8,
    )
    .map(([, value]) => value as string);

describe("seeded cron workflow definitions", () => {
  it("hold no literal env secret", () => {
    // The preload sets INTERNAL_API_SECRET and HATCHET_CLIENT_TOKEN, so a seed
    // that interpolates either is caught here
    expect(envSecretValues().length).toBeGreaterThan(0);

    for (const workflow of cronWorkflows()) {
      const stored = JSON.stringify(workflow);
      for (const secret of envSecretValues()) {
        expect(stored).not.toContain(secret);
      }
    }
  });

  it("hold no literal bearer credential", () => {
    for (const workflow of cronWorkflows()) {
      // A step builds its header from a template input at run time, as in
      // `'Bearer ' + jobsApiKey`, never from a stored token
      expect(JSON.stringify(workflow.definition)).not.toMatch(
        /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/,
      );
    }
  });

  it("no longer include catalog-sync", () => {
    expect(RETIRED_CRON_WORKFLOWS).toContain("catalog-sync");
    expect(cronWorkflows().map((w) => w.name)).not.toContain("catalog-sync");
  });
});

describe("seedCronWorkflows", () => {
  it("deletes retired workflows from the platform organization only", async () => {
    const dialect = new PgDialect({ casing: "snake_case" });
    const deletes: Array<{ sql: string; params: unknown[] }> = [];

    const db = {
      delete: () => ({
        where: (clause: SQL) => {
          deletes.push(dialect.sqlToQuery(clause));
          return { returning: async () => [{ name: "catalog-sync" }] };
        },
      }),
      query: {
        workflowTable: { findFirst: async () => ({ id: "existing" }) },
      },
      update: () => ({ set: () => ({ where: async () => undefined }) }),
      insert: () => ({ values: async () => undefined }),
    };

    await seedCronWorkflows(db, PLATFORM_ORG);

    expect(deletes).toHaveLength(1);
    expect(deletes[0].sql).toContain('"workflow"."name" in');
    expect(deletes[0].sql).toContain('"workflow"."organization_id" =');
    expect(deletes[0].params).toEqual([
      ...RETIRED_CRON_WORKFLOWS,
      PLATFORM_ORG,
    ]);
  });

  it("overwrites the stored definition of a workflow that still exists", async () => {
    const updates: unknown[] = [];

    const db = {
      delete: () => ({
        where: () => ({ returning: async () => [] }),
      }),
      query: {
        workflowTable: { findFirst: async () => ({ id: "existing" }) },
      },
      update: () => ({
        set: (values: unknown) => {
          updates.push(values);
          return { where: async () => undefined };
        },
      }),
      insert: () => ({ values: async () => undefined }),
    };

    await seedCronWorkflows(db, PLATFORM_ORG);

    expect(updates).toEqual(
      cronWorkflows().map((w) =>
        expect.objectContaining({ definition: w.definition }),
      ),
    );
  });
});
