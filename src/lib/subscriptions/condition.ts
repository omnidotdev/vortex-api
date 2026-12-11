/**
 * Subscription conditions: an optional CEL expression a subscription carries
 * to narrow which matching events it receives, evaluated against the event
 * envelope as `event.*` (e.g. `event.data.organizationId == "..."`).
 *
 * The worker evaluates the same expression on live delivery
 * (`vortex-worker` `events/cel-evaluator`); this copy validates a condition
 * when it is written and gates redelivery, so a redelivery can only resend
 * what the live router would have sent. Both fail closed: an expression that
 * does not parse or evaluate to `true` matches nothing
 */

import { evaluate, parse } from "cel-js";

/**
 * String helpers the cel-js standard library lacks, the same set the worker
 * provides, so a condition means the same thing here and on delivery
 */
const celFunctions: Record<string, CallableFunction> = {
  startsWith: (str: string, prefix: string) =>
    typeof str === "string" && str.startsWith(prefix),
  endsWith: (str: string, suffix: string) =>
    typeof str === "string" && str.endsWith(suffix),
  contains: (str: string, sub: string) =>
    typeof str === "string" && str.includes(sub),
  matches: (str: string, pattern: string) => {
    if (typeof str !== "string") return false;
    try {
      return new RegExp(pattern).test(str);
    } catch {
      return false;
    }
  },
};

/**
 * Whether a condition parses as CEL.
 * @param condition - CEL expression
 */
export const isValidCondition = (condition: string): boolean => {
  try {
    return parse(condition).isSuccess;
  } catch {
    return false;
  }
};

/**
 * Whether an event satisfies a subscription condition. No condition matches
 * every event; an unparseable or failing condition matches none.
 * @param condition - CEL expression, or null for none
 * @param event - Event envelope, bound as `event`
 */
export const matchesCondition = (
  condition: string | null | undefined,
  event: Record<string, unknown>,
): boolean => {
  if (!condition) return true;

  try {
    const parsed = parse(condition);
    if (!parsed.isSuccess) return false;

    return evaluate(parsed.cst, { event }, celFunctions) === true;
  } catch {
    return false;
  }
};
