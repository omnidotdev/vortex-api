import { EnvelopArmor } from "@escape.tech/graphql-armor";

import { GRAPHQL_MAX_COMPLEXITY_COST, isProdEnv } from "lib/config/env.config";

/**
 * GraphQL Armor security plugin.
 * @see https://github.com/escape-technologies/graphql-armor
 */
const armor = new EnvelopArmor({
  // https://escape.tech/graphql-armor/docs/plugins/block-field-suggestions
  blockFieldSuggestion: {
    enabled: isProdEnv,
  },
  // https://escape.tech/graphql-armor/docs/plugins/max-depth
  maxDepth: {
    enabled: true,
    n: 10,
    // Measure depth through a fragment spread as the fields it selects.
    // Unflattened, every spread counts as one extra nesting level, so a
    // selection written with fragments reads deeper than the same selection
    // inlined
    flattenFragments: true,
  },
  // https://escape.tech/graphql-armor/docs/plugins/cost-limit
  costLimit: {
    enabled: true,
    maxCost: +GRAPHQL_MAX_COMPLEXITY_COST,
    objectCost: 2,
    scalarCost: 1,
    depthCostFactor: 1.5,
    // Price a fragment spread as the fields it selects, at the depth they sit.
    // Unflattened, every spread counts as one extra nesting level, so a
    // selection written with fragments (the codegen norm) costs 1.5x per spread
    // more than the identical selection inlined. That surcharge protects
    // nothing, since inlining sidesteps it
    flattenFragments: true,
    ignoreIntrospection: true,
  },
});

const { plugins } = armor.protect();

export default plugins;
