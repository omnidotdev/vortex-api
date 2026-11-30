import { describe, expect, it } from "bun:test";

import { seedEventSchemas } from "lib/db/seeds/eventSchema.seed";

type SeededSchema = {
  name: string;
  payloadSchema: {
    properties: Record<string, { type: string | string[]; enum?: string[] }>;
    required: string[];
    additionalProperties: boolean;
  };
};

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

/** The payload Gatekeeper's emitOrganizationUpdated sends */
const gatekeeperPayload = {
  organizationId: "org-1",
  name: "Acme",
  slug: "acme",
  logo: null,
  banner: "https://img.omni.dev/sig/plain/s3://omni-identity/org/org-1/b.jpeg",
  organizationType: "team",
};

describe("gatekeeper.organization.updated schema", () => {
  it("accepts every field Gatekeeper sends", async () => {
    const schema = (await seededSchemas()).find(
      (s) => s.name === "gatekeeper.organization.updated",
    )?.payloadSchema;
    expect(schema).toBeDefined();
    if (!schema) return;

    // additionalProperties is false, so every sent key must be declared
    for (const key of Object.keys(gatekeeperPayload)) {
      expect(Object.keys(schema.properties)).toContain(key);
    }
    for (const key of schema.required) {
      expect(Object.keys(gatekeeperPayload)).toContain(key);
    }
    expect(schema.properties.banner?.type).toEqual(["string", "null"]);
    expect(schema.properties.logo?.type).toEqual(["string", "null"]);
    expect(schema.properties.organizationType?.enum).toEqual([
      "personal",
      "team",
    ]);
    // Type is optional: Gatekeeper sends it only when known
    expect(schema.required).not.toContain("organizationType");
  });
});
