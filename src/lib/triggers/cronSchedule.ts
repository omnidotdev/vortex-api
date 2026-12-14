import { CronExpressionParser } from "cron-parser";

/**
 * When a cron workflow is due. Pure, so the schedule rules are unit tested
 * without the scheduler loop or a database
 */

/** Whether a string names a time zone this runtime knows */
const isTimeZone = (value: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

/**
 * The IANA time zone a workflow's cron expression is read in, from its
 * definition's cron trigger: `trigger.timezone` on a flat definition, or
 * `trigger.config.timezone` on a cron trigger step. Undefined (the server's
 * zone, UTC) when unset or not a real zone, so a bad value never stops a
 * schedule
 */
export function cronTimeZone(definition: unknown): string | undefined {
  if (!definition || typeof definition !== "object") return undefined;
  const def = definition as {
    trigger?: { timezone?: unknown; config?: { timezone?: unknown } };
    steps?: unknown;
  };

  const candidates: unknown[] = [
    def.trigger?.timezone,
    def.trigger?.config?.timezone,
  ];
  if (Array.isArray(def.steps)) {
    for (const step of def.steps as {
      type?: unknown;
      trigger?: { type?: unknown; config?: { timezone?: unknown } };
    }[]) {
      if (step?.type === "trigger" && step.trigger?.type === "cron") {
        candidates.push(step.trigger.config?.timezone);
      }
    }
  }

  const zone = candidates.find(
    (value): value is string =>
      typeof value === "string" && value.trim() !== "",
  );
  return zone && isTimeZone(zone.trim()) ? zone.trim() : undefined;
}

/**
 * The scheduled time of a cron expression's occurrence after `since` and at or
 * before `now`, read in `timeZone` when given; null when none is due. An
 * unreadable expression never fires
 */
export function dueOccurrence(
  cronExpression: string,
  since: Date,
  now: Date,
  timeZone?: string,
): Date | null {
  try {
    const expression = CronExpressionParser.parse(cronExpression, {
      currentDate: since,
      ...(timeZone ? { tz: timeZone } : {}),
    });

    const next = expression.next().toDate();
    return next <= now ? next : null;
  } catch {
    return null;
  }
}
