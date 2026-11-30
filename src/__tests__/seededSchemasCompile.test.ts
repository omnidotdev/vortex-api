import { describe, expect, it } from "bun:test";

import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";

import { seedEventSchemas } from "lib/db/seeds/eventSchema.seed";

type SeededSchema = { name: string; payloadSchema: Record<string, unknown> };

/** Capture the rows the seed would upsert, without a database */
const seededSchemas = async (): Promise<SeededSchema[]> => {
  let rows: SeededSchema[] = [];
  const db = {
    insert: () => ({
      values: (values: SeededSchema[]) => {
        rows = values;
        return { onConflictDoUpdate: async () => undefined };
      },
    }),
  };
  await seedEventSchemas(db, "platform-org");
  return rows;
};

describe("seeded event schemas", () => {
  it("every schema compiles with the dialect the worker validates it under", async () => {
    const schemas = await seededSchemas();
    expect(schemas.length).toBeGreaterThan(0);

    // Same setup as the worker's validator: Ajv's 2020 build (every seeded
    // schema declares draft 2020-12) with the standard formats registered
    const ajv = addFormats(new Ajv2020({ allErrors: true }));
    const failures: string[] = [];
    for (const { name, payloadSchema } of schemas) {
      expect(payloadSchema.$schema).toBe(
        "https://json-schema.org/draft/2020-12/schema",
      );
      try {
        ajv.compile(payloadSchema);
      } catch (err) {
        failures.push(`${name}: ${err instanceof Error ? err.message : err}`);
      }
    }
    expect(failures).toEqual([]);
  });
});
