/**
 * Authentication gate fail-closed tests (P0-4 root).
 *
 * Reproduces the fail-open hole where a request that presented a Bearer token
 * which failed to resolve (garbage/revoked token, or IDP unreachable) was let
 * through with `observer === null`, relying solely on org scoping to protect
 * tenant data. The gate must instead deny any request without a resolved
 * observer, while still allowing introspection.
 *
 * Introspection is judged on the operation that actually runs: another
 * operation in the same document, or the operation's name, must not let a
 * data query through
 */

import { describe, expect, it } from "bun:test";

import { parse } from "graphql";

import { authenticationGatePlugin } from "lib/graphql/plugins/authentication.plugin";

const runGate = (
  observer: unknown,
  source: string,
  operationName?: string,
): (() => void) => {
  return () =>
    authenticationGatePlugin.onExecute({
      args: {
        // biome-ignore lint/suspicious/noExplicitAny: minimal fake execution args
        contextValue: { observer } as any,
        document: parse(source),
        operationName,
      },
    });
};

const DATA_QUERY = "query GetWorkflows { workflows { nodes { rowId } } }";
const DATA_MUTATION =
  "mutation CreateWorkflow { createWorkflow(input: {}) { clientMutationId } }";
const INTROSPECTION =
  "query IntrospectionQuery { __schema { queryType { name } } }";

describe("authentication gate fails closed on null observer", () => {
  it("denies a data query when the observer did not resolve", () => {
    // A bogus/expired Bearer token resolves to observer=null; this must throw
    expect(runGate(null, DATA_QUERY)).toThrow(/Authentication required/);
  });

  it("denies a mutation when the observer did not resolve", () => {
    expect(runGate(null, DATA_MUTATION)).toThrow(/Authentication required/);
  });

  it("allows a request once the observer is resolved", () => {
    expect(runGate({ id: "u1" }, DATA_QUERY)).not.toThrow();
  });

  it("allows a named IntrospectionQuery without an observer", () => {
    expect(runGate(null, INTROSPECTION)).not.toThrow();
  });

  it("allows a query selecting only __schema / __type without an observer", () => {
    expect(
      runGate(
        null,
        '{ __type(name: "Query") { name } __schema { types { name } } }',
      ),
    ).not.toThrow();
  });
});

describe("anonymous introspection is judged on the operation that runs", () => {
  it("denies a data query whose document also holds an introspection decoy", () => {
    const source = `${INTROSPECTION}\n${DATA_QUERY}`;

    expect(runGate(null, source, "GetWorkflows")).toThrow(
      /Authentication required/,
    );
  });

  it("allows the introspection operation of the same document", () => {
    const source = `${INTROSPECTION}\n${DATA_QUERY}`;

    expect(runGate(null, source, "IntrospectionQuery")).not.toThrow();
  });

  it("denies a data query that is only named IntrospectionQuery", () => {
    expect(
      runGate(
        null,
        "query IntrospectionQuery { workflows { nodes { rowId } } }",
      ),
    ).toThrow(/Authentication required/);
  });

  it("denies data fields reached through a root fragment spread", () => {
    const source = `
      query Q { __schema { queryType { name } } ...Data }
      fragment Data on Query { workflows { nodes { rowId } } }
    `;

    expect(runGate(null, source, "Q")).toThrow(/Authentication required/);
  });

  it("denies data fields reached through a root inline fragment", () => {
    expect(
      runGate(
        null,
        "{ __schema { queryType { name } } ... on Query { workflows { nodes { rowId } } } }",
      ),
    ).toThrow(/Authentication required/);
  });

  it("denies a data field mixed in beside introspection", () => {
    expect(
      runGate(
        null,
        "{ __schema { queryType { name } } workflows { nodes { rowId } } }",
      ),
    ).toThrow(/Authentication required/);
  });

  it("denies a document with several operations and no operation name", () => {
    expect(runGate(null, `${INTROSPECTION}\n${DATA_QUERY}`)).toThrow(
      /Authentication required/,
    );
  });
});
