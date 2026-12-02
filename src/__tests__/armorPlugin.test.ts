import { describe, expect, it } from "bun:test";

import { createSchema, createYoga } from "graphql-yoga";

import armorPlugin from "lib/graphql/plugins/armor.plugin";

const yoga = createYoga({
  schema: createSchema({
    typeDefs: /* GraphQL */ `
      type Node {
        a: String
        b: String
        c: String
        d: String
        e: String
        f: String
        g: String
        h: String
        child: Node
        children(first: Int): [Node]
      }

      type Query {
        node: Node
      }
    `,
    resolvers: { Query: { node: () => null } },
  }),
  plugins: armorPlugin,
  maskedErrors: false,
});

/** Run a query and return its error messages (empty when it was accepted) */
const errorsFor = async (query: string) => {
  const response = await yoga.fetch("http://localhost/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  const body = (await response.json()) as {
    errors?: { message: string }[];
  };
  return (body.errors ?? []).map((e) => e.message);
};

describe("armor cost and depth limits", () => {
  it("prices a selection written with fragments like the same selection inlined", async () => {
    // scores ~2300 when each spread counts as an extra nesting level (over a
    // 1000 limit), and ~640 flattened
    const query = /* GraphQL */ `
      query Fragments {
        node {
          children(first: 10) {
            ...Outer
          }
        }
      }
      fragment Outer on Node {
        a b c d e f g h
        child {
          ...Inner
        }
      }
      fragment Inner on Node {
        a b c d e f g h
      }
    `;

    expect(await errorsFor(query)).toEqual([]);
  });

  it("measures depth through fragments like the same selection inlined", async () => {
    // five levels of real nesting; each spread used to add a level, which put
    // this at 11, over a depth limit of 10
    const query = /* GraphQL */ `
      query Deep {
        node { ...L1 }
      }
      fragment L1 on Node { child { ...L2 } }
      fragment L2 on Node { child { ...L3 } }
      fragment L3 on Node { child { ...L4 } }
      fragment L4 on Node { child { ...L5 } }
      fragment L5 on Node { a }
    `;

    expect(await errorsFor(query)).toEqual([]);
  });

  it("still rejects a query whose real cost is over the limit", async () => {
    const errors = await errorsFor(
      "{ node { children(first: 100) { a b c children(first: 100) { a } } } }",
    );

    expect(errors.some((m) => m.includes("Query Cost limit"))).toBe(true);
  });

  it("still rejects a query whose real depth is over the limit", async () => {
    const errors = await errorsFor(
      "{ node { child { child { child { child { child { child { child { child { child { child { a } } } } } } } } } } } }",
    );

    expect(errors.some((m) => m.includes("Query depth limit"))).toBe(true);
  });
});
