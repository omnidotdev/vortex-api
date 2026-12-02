import { EnvelopArmor } from "@escape.tech/graphql-armor";
import { createQueryLimitsPlugin } from "@omnidotdev/providers/graphql";

import { GRAPHQL_MAX_COMPLEXITY_COST, isProdEnv } from "lib/config/env.config";

/**
 * Cost limit used when GRAPHQL_MAX_COMPLEXITY_COST is unset or malformed, so
 * the limit fails closed instead of letting every query through. Lists are
 * priced at the rows they read (`first`/`last`, or the default page size of 100
 * when left out). This sits 25% over the costliest operation vortex-api's
 * clients send at full pages (Workflow, ~93,231). Three nested lists of 100 are
 * refused
 */
const DEFAULT_MAX_COST = 120_000;

/**
 * Resolve the cost limit from the raw env value, falling back to the default
 * for a missing, non-numeric, or non-positive value
 */
const resolveMaxCost = (raw: string | number | undefined): number => {
  const parsed = raw === undefined || raw === "" ? Number.NaN : Number(raw);

  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_COST;
};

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
  // priced by the query limits plugin below instead, which reads `first`
  // from the variables; armor's own cost limit counts a variable or omitted
  // `first` as one row
  costLimit: {
    enabled: false,
  },
});

/**
 * Armor plus the query limits: `first`/`last` over 100 is refused, a list
 * queried with neither gets 100 rows, and an operation costing more than the
 * cost limit (lists priced at the rows they read) is refused
 */
const plugins = [
  ...armor.protect().plugins,
  createQueryLimitsPlugin({
    maxCost: resolveMaxCost(GRAPHQL_MAX_COMPLEXITY_COST),
    objectCost: 2,
    scalarCost: 1,
    depthCostFactor: 1.5,
  }),
];

export default plugins;
