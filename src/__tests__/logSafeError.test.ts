import { describe, expect, it, spyOn } from "bun:test";

import { DrizzleQueryError } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { createSchema, createYoga } from "graphql-yoga";

import {
  logSafeError,
  logSafeStack,
  redactQueryParams,
  safeYogaLogger,
} from "lib/logging/logSafeError";

const SECRET = "whsec_subscription_secret";

const failedQuery = (cause = new Error("deadlock detected")) =>
  new DrizzleQueryError(
    'insert into "event_subscription" ("hmac_secret") values ($1)',
    [SECRET],
    cause,
  );

describe("logSafeError", () => {
  it("never logs a failed query's parameters", () => {
    const logged = logSafeError(failedQuery());

    expect(logged).toBe("failed query: deadlock detected");
    expect(logged).not.toContain(SECRET);
  });

  it("recognizes a failed query through its GraphQL error", () => {
    const error = new GraphQLError(failedQuery().message, {
      originalError: failedQuery(),
    });

    expect(logSafeError(error)).toBe("failed query: deadlock detected");
  });

  it("names any other error by its message", () => {
    expect(logSafeError(new TypeError("boom"))).toBe("TypeError: boom");
    expect(logSafeError("thrown string")).toBe("unknown error");
  });
});

describe("logSafeStack", () => {
  it("never logs a failed query's own stack, only its driver error's", () => {
    const cause = new Error("deadlock detected");
    const error = failedQuery(cause);

    expect(logSafeStack(error)).toBe(cause.stack);
    expect(logSafeStack(error) ?? "").not.toContain(SECRET);
  });

  it("keeps any other error's stack", () => {
    const error = new TypeError("boom");

    expect(logSafeStack(error)).toBe(error.stack);
    expect(logSafeStack("thrown string")).toBeUndefined();
  });
});

describe("redactQueryParams", () => {
  it("drops a failed query's parameters from its message", () => {
    const redacted = redactQueryParams(failedQuery().message);

    expect(redacted).toStartWith("Failed query: insert into");
    expect(redacted).toEndWith("\nparams: [redacted]");
    expect(redacted).not.toContain(SECRET);
  });

  it("leaves any other text as it is", () => {
    expect(redactQueryParams("connection refused")).toBe("connection refused");
  });
});

describe("safeYogaLogger", () => {
  it("never logs the parameters of a failed query Yoga masks", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});

    const yoga = createYoga({
      schema: createSchema({
        typeDefs: "type Query { subscription: String }",
        resolvers: {
          Query: {
            subscription: () => {
              throw failedQuery();
            },
          },
        },
      }),
      maskedErrors: true,
      logging: safeYogaLogger,
    });

    const response = await yoga.fetch("http://localhost/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ subscription }" }),
    });
    await response.text();

    const logged = errorSpy.mock.calls.flat().map(String).join("\n");
    errorSpy.mockRestore();

    expect(logged).toContain("failed query: deadlock detected");
    expect(logged).not.toContain(SECRET);
  });
});
