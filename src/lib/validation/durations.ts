import { SafeError } from "postgraphile/grafast";

/**
 * Durations the worker accepts: a number with an optional ms, s, m, or h
 * unit, where a bare number is milliseconds. Keep in sync with `parseDelay`
 * in vortex-worker `src/dsl/executor.ts`, which refuses anything else when
 * the step runs
 */
const DURATION_PATTERN = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i;

/**
 * The duration fields of each step type that has one. A `required` duration
 * has no default in the worker, so an empty one fails the step when it runs
 */
const DURATION_FIELDS: Record<
  string,
  { config: string; field: string; label: string; required?: boolean }
> = {
  collect: { config: "collect", field: "timeout", label: "timeout" },
  race: { config: "race", field: "timeout", label: "timeout" },
  state_wait: {
    config: "stateWait",
    field: "timeout",
    label: "timeout",
    required: true,
  },
  try_catch: { config: "tryCatch", field: "retryDelay", label: "retry delay" },
  // The editor's collect node keeps its settings in `data`
  collectNode: { config: "data", field: "timeout", label: "timeout" },
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const isEmptyDuration = (value: unknown): boolean =>
  value === undefined || value === null || value === "";

/** An empty duration falls back to the step's default, unless it has none */
const isValidDuration = (value: unknown, required = false): boolean =>
  isEmptyDuration(value)
    ? !required
    : typeof value === "string" && DURATION_PATTERN.test(value);

/** How a refused duration is shown */
const describeDuration = (value: unknown): string => {
  if (isEmptyDuration(value)) return "is missing";
  return typeof value === "string" ? JSON.stringify(value) : "is not text";
};

/** The name a step or editor node is shown by */
const stepLabel = (
  step: Record<string, unknown>,
  config: Record<string, unknown>,
): string => {
  for (const name of [step.name, config.label, step.id]) {
    if (typeof name === "string" && name) return name;
  }

  return "A step";
};

/**
 * Every duration in a workflow definition the worker would refuse, at any
 * depth (nested steps, editor nodes). Walks iteratively, so a deeply nested
 * definition cannot overflow the stack
 */
export const findInvalidDurations = (definition: unknown): string[] => {
  const found: string[] = [];
  const pending: unknown[] = [definition];

  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || typeof value !== "object") continue;

    if (Array.isArray(value)) {
      // Reversed, so the findings keep the definition's order
      for (let i = value.length - 1; i >= 0; i--) pending.push(value[i]);
      continue;
    }

    const step = value as Record<string, unknown>;
    const spec =
      typeof step.type === "string" && Object.hasOwn(DURATION_FIELDS, step.type)
        ? DURATION_FIELDS[step.type]
        : undefined;
    const config = spec ? asRecord(step[spec.config]) : null;

    if (spec && config && !isValidDuration(config[spec.field], spec.required)) {
      found.push(
        `${stepLabel(step, config)} ${spec.label} ${describeDuration(
          config[spec.field],
        )}`,
      );
    }

    const children = Object.values(step);
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
  }

  return found;
};

/**
 * Why a workflow definition is refused for its durations, or `null` when
 * every duration is valid
 */
export const invalidDurationError = (definition: unknown): string | null => {
  const invalid = findInvalidDurations(definition);
  if (invalid.length === 0) return null;

  return `This workflow has a duration that is not valid: ${invalid.join(", ")}. Use a number with ms, s, m, or h, such as 30s, 5m, or 2h`;
};

/** Throw a {@link SafeError} when {@link invalidDurationError} refuses */
export function validateWorkflowDurations(definition: unknown): void {
  const error = invalidDurationError(definition);
  if (error) throw new SafeError(error);
}
