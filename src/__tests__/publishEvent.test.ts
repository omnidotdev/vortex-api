/**
 * Unit tests for publishEvent error handling.
 *
 * Tests the error classification logic in `executePublishEvent` to verify
 * that specific failure modes produce the correct GraphQLError codes rather
 * than opaque INTERNAL_SERVER_ERROR responses.
 */

import { describe, expect, it, mock } from "bun:test";
import { randomUUID } from "node:crypto";

// The plugin reaches for `eventsClient` via a dynamic `import("server")` on the
// publish path. Stubbing it keeps importing/exercising the plugin from booting
// the real server entry module (which calls validateEnv and app.listen). No
// other test imports `server`, so this mock cannot leak across files
mock.module("server", () => ({ eventsClient: null }));

import { and, desc, eq } from "drizzle-orm";
import { GraphQLError } from "graphql";

import {
  executePublishEvent,
  matchGlobPattern,
} from "../lib/graphql/plugins/publishEvent.plugin";

// executePublishEvent is fully dependency-injected (db and every collaborator
// are parameters), so the cases below pass fakes directly, with no module
// mocking

// -- Helpers --

const fakeObserver = {
  id: randomUUID(),
  email: "test@omni.dev",
  name: "Test User",
  createdAt: new Date(),
  updatedAt: new Date(),
};

const baseInput = {
  organizationId: randomUUID(),
  type: "user.created",
  subject: null,
  data: { userId: "u-1" },
  idempotencyKey: null,
  correlationId: null,
};

/** Build a mock db pool with configurable query results */
const createMockDb = (overrides?: {
  membershipResult?: unknown;
  routingRulesResult?: unknown[] | Error;
  workflowResult?: unknown;
}) => {
  const defaults = {
    membershipResult: {
      userId: fakeObserver.id,
      organizationId: baseInput.organizationId,
    } as unknown,
    routingRulesResult: [] as unknown[],
    workflowResult: null as unknown,
  };
  const opts = { ...defaults, ...overrides };

  return {
    query: {
      userOrganizationTable: {
        findFirst: mock(async () => opts.membershipResult),
      },
      eventRoutingRuleTable: {
        findMany: mock(async () => {
          if (opts.routingRulesResult instanceof Error) {
            throw opts.routingRulesResult;
          }
          return opts.routingRulesResult;
        }),
      },
      workflowTable: {
        findFirst: mock(async () => opts.workflowResult),
        findMany: mock(async () =>
          opts.workflowResult ? [opts.workflowResult] : [],
        ),
      },
    },
    insert: mock(() => ({
      values: mock(() => ({
        returning: mock(async () => [{ id: randomUUID() }]),
      })),
    })),
    update: mock(() => ({
      set: mock(() => ({
        where: mock(async () => {}),
      })),
    })),
  };
};

// Stub tables (only used as drizzle references, not queried directly)
const stubEventTable = {
  organizationId: "organizationId",
  enabled: "enabled",
  priority: "priority",
};

const stubWfTable = {
  id: "id",
  isActive: "isActive",
};

const stubWfRunTable = {
  id: "id",
};

// -- Tests --

describe("executePublishEvent error handling", () => {
  describe("workspace access", () => {
    it("rejects a workspace the request's live memberships leave out, even with a copied membership", async () => {
      // Vortex's copy still lists the membership (a removal that never
      // reached it), but authentication resolved none for this request
      const db = createMockDb();

      try {
        await executePublishEvent(
          baseInput,
          fakeObserver as never,
          [],
          db as never,
          true,
          mock(async () => {}) as never,
          randomUUID,
          matchGlobPattern,
          and,
          eq,
          desc,
          stubEventTable as never,
          stubWfTable as never,
          stubWfRunTable as never,
        );
        expect(true).toBe(false);
      } catch (err) {
        expect(err).toBeInstanceOf(GraphQLError);
        expect((err as GraphQLError).message).toBe(
          "Not a member of this workspace",
        );
      }
      expect(db.query.userOrganizationTable.findFirst).not.toHaveBeenCalled();
    });
  });

  describe("EVENT_PUBLISHING_UNAVAILABLE", () => {
    it("throws with code EVENT_PUBLISHING_UNAVAILABLE when no backend is configured", async () => {
      const db = createMockDb();

      try {
        await executePublishEvent(
          baseInput,
          fakeObserver as never,
          [baseInput.organizationId],
          db as never,
          false, // hatchetConfigured = false
          mock(async () => {}) as never,
          randomUUID,
          matchGlobPattern,
          and,
          eq,
          desc,
          stubEventTable as never,
          stubWfTable as never,
          stubWfRunTable as never,
        );
        expect(true).toBe(false);
      } catch (err) {
        expect(err).toBeInstanceOf(GraphQLError);
        const gqlErr = err as GraphQLError;
        expect(gqlErr.extensions?.code).toBe("EVENT_PUBLISHING_UNAVAILABLE");
        expect(gqlErr.message).toContain("not available");
      }
    });
  });

  describe("EVENT_ROUTING_ERROR", () => {
    it("throws with code EVENT_ROUTING_ERROR when routing rule query fails", async () => {
      const db = createMockDb({
        routingRulesResult: new Error("connection refused"),
      });

      try {
        await executePublishEvent(
          baseInput,
          fakeObserver as never,
          [baseInput.organizationId],
          db as never,
          true, // hatchetConfigured = true
          mock(async () => {}) as never,
          randomUUID,
          matchGlobPattern,
          and,
          eq,
          desc,
          stubEventTable as never,
          stubWfTable as never,
          stubWfRunTable as never,
        );
        expect(true).toBe(false);
      } catch (err) {
        expect(err).toBeInstanceOf(GraphQLError);
        const gqlErr = err as GraphQLError;
        expect(gqlErr.extensions?.code).toBe("EVENT_ROUTING_ERROR");
        expect(gqlErr.message).toContain("routing rules");
      }
    });
  });

  describe("EVENT_DISPATCH_FAILED", () => {
    it("throws with code EVENT_DISPATCH_FAILED when all dispatches fail", async () => {
      const workflowId = randomUUID();

      const db = createMockDb({
        routingRulesResult: [
          {
            id: randomUUID(),
            organizationId: baseInput.organizationId,
            typePattern: "user.*",
            workflowId,
            enabled: true,
            priority: 1,
          },
        ],
        workflowResult: {
          id: workflowId,
          name: "test-wf",
          isActive: true,
          definition: { nodes: [], edges: [] },
        },
      });

      // Hatchet push fails
      const failingPush = mock(async () => {
        throw new Error("Hatchet unavailable");
      });

      try {
        await executePublishEvent(
          baseInput,
          fakeObserver as never,
          [baseInput.organizationId],
          db as never,
          true, // hatchetConfigured = true (but push will throw)
          failingPush as never,
          randomUUID,
          matchGlobPattern,
          and,
          eq,
          desc,
          stubEventTable as never,
          stubWfTable as never,
          stubWfRunTable as never,
        );
        expect(true).toBe(false);
      } catch (err) {
        expect(err).toBeInstanceOf(GraphQLError);
        const gqlErr = err as GraphQLError;
        expect(gqlErr.extensions?.code).toBe("EVENT_DISPATCH_FAILED");
        expect(gqlErr.extensions?.eventId).toBeString();
        expect(gqlErr.message).toContain("failed to dispatch");
      }
    });
  });

  describe("successful publish (no errors)", () => {
    it("returns eventId and empty workflowsTriggered when no rules match", async () => {
      const db = createMockDb({
        routingRulesResult: [],
      });

      const result = await executePublishEvent(
        baseInput,
        fakeObserver as never,
        [baseInput.organizationId],
        db as never,
        true,
        mock(async () => {}) as never,
        randomUUID,
        matchGlobPattern,
        and,
        eq,
        desc,
        stubEventTable as never,
        stubWfTable as never,
        stubWfRunTable as never,
      );

      expect(result.eventId).toBeString();
      expect(result.workflowsTriggered).toEqual([]);
    });
  });
});

describe("matchGlobPattern", () => {
  it("matches wildcard '*' against any value", () => {
    expect(matchGlobPattern("*", "anything")).toBe(true);
    expect(matchGlobPattern("*", "")).toBe(true);
  });

  it("matches prefix glob 'user.*'", () => {
    expect(matchGlobPattern("user.*", "user.created")).toBe(true);
    expect(matchGlobPattern("user.*", "user.deleted")).toBe(true);
    expect(matchGlobPattern("user.*", "org.created")).toBe(false);
  });

  it("matches exact strings", () => {
    expect(matchGlobPattern("user.created", "user.created")).toBe(true);
    expect(matchGlobPattern("user.created", "user.deleted")).toBe(false);
  });
});
