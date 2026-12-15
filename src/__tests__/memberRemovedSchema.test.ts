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

describe("gatekeeper.member.removed schema", () => {
  it("accepts exactly what Gatekeeper's emitMemberRemoved sends", async () => {
    const schema = (await seededSchemas()).find(
      (s) => s.name === "gatekeeper.member.removed",
    )?.payloadSchema;
    expect(schema).toBeDefined();
    if (!schema) return;

    const validate = addFormats(new Ajv2020({ allErrors: true })).compile(
      schema,
    );

    expect(validate({ organizationId: "org-1", userId: "user-1" })).toBe(true);
    // Receivers act on one member of one workspace, so both ids are required
    expect(validate({ organizationId: "org-1" })).toBe(false);
    expect(validate({ userId: "user-1" })).toBe(false);
  });
});

describe("gatekeeper.member.role_changed schema", () => {
  it("accepts exactly what Gatekeeper's emitMemberRoleChanged sends", async () => {
    const schema = (await seededSchemas()).find(
      (s) => s.name === "gatekeeper.member.role_changed",
    )?.payloadSchema;
    expect(schema).toBeDefined();
    if (!schema) return;

    const validate = addFormats(new Ajv2020({ allErrors: true })).compile(
      schema,
    );

    expect(
      validate({
        organizationId: "org-1",
        userId: "user-1",
        oldRole: "admin",
        newRole: "member",
      }),
    ).toBe(true);
    expect(validate({ organizationId: "org-1" })).toBe(false);
    expect(validate({ userId: "user-1" })).toBe(false);
  });
});
