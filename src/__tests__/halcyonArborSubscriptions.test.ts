import { describe, expect, test } from "bun:test";

import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import jsonata from "jsonata";

import { seedEventSchemas } from "lib/db/seeds/eventSchema.seed";
import {
  HALCYON_ARBOR_TRANSFORM,
  halcyonArborDelivery,
  halcyonArborSubscriptions,
} from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";

/** The envelope the worker builds in envelope mode, before the transform */
const envelope = (type: string, data: Record<string, unknown>) => ({
  specversion: "1.0",
  id: "evt-1",
  type,
  source: "omni.arbor",
  subject: "subject-1",
  time: "2026-12-16T12:00:00.000Z",
  data,
  organizationid: "org-1",
  correlationid: null,
});

const transform = (type: string, data: Record<string, unknown>) =>
  jsonata(HALCYON_ARBOR_TRANSFORM).evaluate(envelope(type, data));

describe("Halcyon Arbor subscriptions", () => {
  const subs = halcyonArborSubscriptions({
    apiUrl: "https://forge.halcyon.omni.dev/",
    secret: "forge-secret",
  });

  test("one subscription per Arbor event family, to the forge's Arbor webhook", () => {
    expect(subs.map((s) => [s.name, s.typePattern])).toEqual([
      ["halcyon-arbor-pull-requests", "arbor.pull_request.*"],
      ["halcyon-arbor-changes-merged", "arbor.change.merged"],
      [
        "halcyon-arbor-verification-checks",
        "arbor.verification_check.reported",
      ],
      ["halcyon-arbor-grants-revoked", "arbor.product_grant.revoked"],
    ]);
    for (const sub of subs) {
      expect(sub).toMatchObject({
        sourcePattern: "omni.arbor",
        targetUrl: "https://forge.halcyon.omni.dev/webhooks/arbor",
        hmacSecret: "forge-secret",
        signatureHeader: "x-vortex-signature",
        payloadMode: "envelope",
        transform: HALCYON_ARBOR_TRANSFORM,
      });
    }
  });

  test("matches every pull request state change and nothing unrelated", () => {
    const matchesAny = (type: string) =>
      subs.some((s) => matchGlobPattern(s.typePattern, type));

    for (const type of [
      "arbor.pull_request.created",
      "arbor.pull_request.merged",
      "arbor.pull_request.closed",
      "arbor.pull_request.reopened",
      "arbor.change.merged",
      "arbor.verification_check.reported",
      "arbor.product_grant.revoked",
    ]) {
      expect(matchesAny(type)).toBe(true);
    }
    for (const type of [
      "arbor.product_grant.created",
      "arbor.repository.pushed",
      "arbor.repository.created",
      "arbor.ref.created",
    ]) {
      expect(matchesAny(type)).toBe(false);
    }
  });

  test("a pull request event keeps ids only", async () => {
    const body = await transform("arbor.pull_request.merged", {
      pullRequestId: "pr-1",
      mergeCommitSha: "abc123",
      repositoryId: "repo-1",
      sourceBranch: "halcyon/site/abcd1234",
      targetBranch: "main",
      title: "Customer text that must not leave Vortex",
    });

    expect(body).toEqual({
      id: "evt-1",
      type: "arbor.pull_request.merged",
      repositoryId: "repo-1",
      pullRequestId: "pr-1",
      sourceBranch: "halcyon/site/abcd1234",
    });
  });

  test("a merged change drops its title and references", async () => {
    const body = await transform("arbor.change.merged", {
      changeId: "change-1",
      repositoryId: "repo-1",
      pullRequestId: null,
      title: "Fix the hero image",
      references: [{ product: "runa", id: "T-1" }],
    });

    expect(body).toEqual({
      id: "evt-1",
      type: "arbor.change.merged",
      repositoryId: "repo-1",
      pullRequestId: null,
      changeId: "change-1",
    });
  });

  test("a check result carries its status as the state", async () => {
    const body = await transform("arbor.verification_check.reported", {
      changeId: "change-1",
      repositoryId: "repo-1",
      pullRequestId: "pr-1",
      name: "unit-tests",
      status: "passed",
      required: true,
    });

    expect(body).toEqual({
      id: "evt-1",
      type: "arbor.verification_check.reported",
      repositoryId: "repo-1",
      pullRequestId: "pr-1",
      changeId: "change-1",
      state: "passed",
    });
  });

  test("a revoked grant names the repository and the product's service user", async () => {
    const body = await transform("arbor.product_grant.revoked", {
      grantId: "grant-1",
      repositoryId: "repo-1",
      organizationId: "org-1",
      serviceUserId: "svc-halcyon",
      revokedById: "user-1",
      revokedAt: "2026-12-16T12:00:00.000Z",
    });

    expect(body).toEqual({
      id: "evt-1",
      type: "arbor.product_grant.revoked",
      repositoryId: "repo-1",
      serviceUserId: "svc-halcyon",
    });
  });

  test("seeds nothing and warns when the forge URL or secret is unset", () => {
    for (const env of [
      { apiUrl: undefined, secret: "s" },
      { apiUrl: "https://forge.halcyon.omni.dev", secret: undefined },
      { apiUrl: "", secret: "" },
    ]) {
      const warnings: string[] = [];
      expect(halcyonArborDelivery(env, (m) => warnings.push(m))).toEqual([]);
      expect(warnings).toEqual([
        "HALCYON_FORGE_URL / HALCYON_ARBOR_EVENTS_SECRET not set, Arbor pull request delivery to Halcyon disabled",
      ]);
    }
  });

  test("seeds all four when both are set", () => {
    const warnings: string[] = [];
    const seeded = halcyonArborDelivery(
      { apiUrl: "https://forge.halcyon.omni.dev", secret: "s" },
      (m) => warnings.push(m),
    );
    expect(seeded).toHaveLength(4);
    expect(warnings).toEqual([]);
  });
});

describe("Arbor grant and check event schemas", () => {
  const seeded = async () => {
    let rows: { name: string; payloadSchema: Record<string, unknown> }[] = [];
    const db = {
      insert: () => ({
        values: (values: typeof rows) => {
          rows = values;
          return { onConflictDoUpdate: async () => undefined };
        },
      }),
    };
    await seedEventSchemas(db, "platform-org");
    return rows;
  };

  test("registers the grant and check events", async () => {
    const names = (await seeded()).map((s) => s.name);
    for (const name of [
      "arbor.product_grant.created",
      "arbor.product_grant.revoked",
      "arbor.verification_check.reported",
    ]) {
      expect(names).toContain(name);
    }
  });

  test("the assumed payloads validate, and a missing required id does not", async () => {
    const ajv = addFormats(new Ajv2020({ allErrors: true }));
    const schemas = new Map(
      (await seeded()).map((s) => [s.name, s.payloadSchema]),
    );
    const validate = (name: string, data: unknown) =>
      ajv.compile(schemas.get(name) ?? {})(data);

    const grant = {
      grantId: "grant-1",
      repositoryId: "repo-1",
      organizationId: "org-1",
      serviceUserId: "svc-halcyon",
    };
    expect(
      validate("arbor.product_grant.created", {
        ...grant,
        grantedById: "user-1",
        refPatterns: ["refs/heads/halcyon/**"],
        landWhenChecksPass: false,
        createdAt: "2026-12-16T12:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      validate("arbor.product_grant.revoked", {
        ...grant,
        revokedById: null,
        revokedAt: "2026-12-16T12:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      validate("arbor.verification_check.reported", {
        changeId: "change-1",
        repositoryId: "repo-1",
        pullRequestId: null,
        name: "unit-tests",
        status: "failed",
        required: true,
      }),
    ).toBe(true);

    expect(
      validate("arbor.product_grant.revoked", {
        ...grant,
        repositoryId: undefined,
      }),
    ).toBe(false);
    expect(
      validate("arbor.verification_check.reported", {
        changeId: "change-1",
        repositoryId: "repo-1",
        name: "unit-tests",
        status: "green",
        required: true,
      }),
    ).toBe(false);
  });
});
