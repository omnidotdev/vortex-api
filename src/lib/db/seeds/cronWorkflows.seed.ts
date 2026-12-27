import { and, eq, inArray } from "drizzle-orm";

import { workflowTable } from "lib/db/schema";

/**
 * How long a single-call Bifrost job step keeps trying, in total: three
 * attempts of at most 30 seconds with 10 and 20 second waits between them
 */
export const BIFROST_JOB_TIMEOUT_MS = 150_000;

/**
 * How a polled Bifrost job is followed: a post every 15 seconds, for at most
 * 25 minutes, inside the worker's 30 minute run limit
 */
export const BIFROST_POLL = { intervalMs: 15_000, maxPolls: 100 };

/** How long a polled job step may run in total, with room for slow answers */
export const BIFROST_POLL_TIMEOUT_MS = 27 * 60_000;

/**
 * One POST to the job with the jobs key, retrying a network error, 429, or
 * 5xx up to three times (the worker never retries a failed run itself).
 * Defines `post(body)` for the rest of the script
 */
const postSource = (job: string): string[] => [
  "const { bifrostApiUrl, jobsApiKey } = input;",
  `if (!bifrostApiUrl || !jobsApiKey) throw new Error('[bifrost-${job}] Bifrost jobs are not configured');`,
  "const post = async (body) => {",
  "  let lastError = '';",
  "  for (let attempt = 1; attempt <= 3; attempt++) {",
  "    try {",
  `      const res = await fetch(bifrostApiUrl.replace(/\\/+$/, '') + '/webhooks/jobs/${job}', {`,
  "        method: 'POST',",
  "        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + jobsApiKey },",
  "        body: JSON.stringify(body),",
  "        signal: AbortSignal.timeout(30000),",
  "      });",
  "      if (res.ok) return await res.json();",
  "      lastError = 'status ' + res.status;",
  "      if (res.status !== 429 && res.status < 500) break;",
  "    } catch (err) {",
  "      lastError = (err && err.name) || 'network error';",
  "    }",
  "    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 10000));",
  "  }",
  `  throw new Error('[bifrost-${job}] job failed: ' + lastError);`,
  "};",
];

/**
 * Script for a code step that runs one of Bifrost's scheduled jobs: POST to
 * `/webhooks/jobs/<job>` with the jobs key. The job's own result is the step
 * output, so the run history shows what it did. Inputs come from the platform
 * template env (BIFROST_API_URL, BIFROST_JOBS_KEY); the key input's name keeps
 * it redacted in the step log.
 *
 * A polled job runs longer than one request: the step names this run with a
 * fresh `runKey`, posts it until the answer's `done` is no longer false
 * (waiting between posts), and fails the run when the job reports `ok: false`
 */
const bifrostJobSource = (
  job: string,
  poll?: { intervalMs: number; maxPolls: number },
): string =>
  [
    ...postSource(job),
    ...(poll
      ? [
          "const runKey = 'run-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);",
          `for (let n = 1; n <= ${poll.maxPolls}; n++) {`,
          "  const result = await post({ runKey });",
          "  if (result && result.done === false) {",
          `    if (n < ${poll.maxPolls}) await new Promise((resolve) => setTimeout(resolve, ${poll.intervalMs}));`,
          "    continue;",
          "  }",
          `  if (result && result.ok === false) throw new Error('[bifrost-${job}] ' + String(result.error || result.status || 'job failed').slice(0, 200));`,
          "  return result;",
          "}",
          `throw new Error('[bifrost-${job}] job still running after ${Math.round((poll.intervalMs * poll.maxPolls) / 60_000)} minutes');`,
        ]
      : ["return await post({});"]),
  ].join("\n");

/**
 * A platform cron workflow that runs one Bifrost scheduled job. `timezone` is
 * an IANA zone the expression is read in (the scheduler's `cronTimeZone`).
 * `poll` follows a long job to its end (see bifrostJobSource)
 */
const bifrostJobWorkflow = ({
  name,
  description,
  job,
  cronExpression,
  timezone,
  poll = false,
}: {
  name: string;
  description: string;
  job: string;
  cronExpression: string;
  timezone: string;
  poll?: boolean;
}) => ({
  name,
  description,
  cronExpression,
  definition: {
    version: "1.0",
    settings: { timeout: poll ? "28m" : "3m" },
    // The worker walks `edges` only (a step's `next` is for the editor), so
    // without them a run stops after the trigger and reports success
    edges: [
      { source: "trigger", target: "run-job" },
      { source: "run-job", target: "end" },
    ],
    steps: [
      {
        id: "trigger",
        type: "trigger",
        name: "Schedule",
        position: { x: 0, y: 0 },
        trigger: {
          type: "cron",
          config: { expression: cronExpression, timezone },
        },
        next: "run-job",
      },
      {
        id: "run-job",
        type: "code",
        name: "Run Bifrost job",
        position: { x: 0, y: 100 },
        code: {
          // Trusted platform-org system workflow: in-process, like the
          // seeded Fractal email workflows. Gated to the platform org by the
          // worker
          sandbox: "native",
          inputs: {
            bifrostApiUrl: "{{ env.BIFROST_API_URL }}",
            jobsApiKey: "{{ env.BIFROST_JOBS_KEY }}",
          },
          source: bifrostJobSource(job, poll ? BIFROST_POLL : undefined),
          timeout: poll ? BIFROST_POLL_TIMEOUT_MS : BIFROST_JOB_TIMEOUT_MS,
        },
        next: "end",
      },
      {
        id: "end",
        type: "stop",
        name: "Done",
        position: { x: 0, y: 200 },
        stop: { status: "success" },
      },
    ],
  },
});

/**
 * System cron workflow definitions seeded on startup. These run under the
 * platform organization. Vortex owns their schedule, retries, run history, and
 * on/off switch; the service they call owns the logic.
 *
 * A definition is stored as written and sent to the engine with every run, so
 * it must never hold a credential: a step reads its key from the platform
 * template env (`{{ env.X }}`) at run time
 */
export const cronWorkflows = () => [
  // The Bifrost staff reminder digest: each owner is emailed their open
  // reminders that are due, daily at 9am staff time
  bifrostJobWorkflow({
    name: "bifrost-reminders-digest",
    description:
      "Email each Bifrost staff member their open reminders that are due",
    job: "reminders-digest",
    cronExpression: "0 9 * * *",
    timezone: "America/Chicago",
  }),
  // The Bifrost market pulse: Fractal's pricing against the hosting platforms
  // staff track, monthly on the 1st at 9am staff time. The run takes minutes,
  // so the step follows it to the end
  bifrostJobWorkflow({
    name: "bifrost-market-pulse",
    description:
      "Compare Fractal's pricing with the tracked hosting platforms and email staff a summary",
    job: "market-pulse",
    cronExpression: "0 9 1 * *",
    timezone: "America/Chicago",
    poll: true,
  }),
];

/**
 * System cron workflows that no longer exist, removed from the platform
 * organization on startup along with their run history.
 *
 * `catalog-sync` stored the service principal's secret in its definition and
 * never ran: its step type is not one the worker executes, its endpoint only
 * returned npm search results (not the catalog Vortex serves, which is
 * generated from the worker's installed integrations), and nothing it did
 * opened a PR
 */
export const RETIRED_CRON_WORKFLOWS: readonly string[] = ["catalog-sync"];

/**
 * Seed system cron workflows for the platform organization.
 * Idempotent: finds by name + organizationId, inserts if missing, updates if
 * present. An update keeps the workflow's on/off state, so a workflow switched
 * off in Vortex stays off across deploys
 */
async function seedCronWorkflows(
  // biome-ignore lint/suspicious/noExplicitAny: drizzle db instance type varies by driver
  db: any,
  organizationId: string,
) {
  const retired = await db
    .delete(workflowTable)
    .where(
      and(
        inArray(workflowTable.name, [...RETIRED_CRON_WORKFLOWS]),
        eq(workflowTable.organizationId, organizationId),
      ),
    )
    .returning({ name: workflowTable.name });

  for (const { name } of retired) {
    // biome-ignore lint/suspicious/noConsole: Seed script logging
    console.log(`Removed retired cron workflow ${name}`);
  }

  let seeded = 0;

  for (const wf of cronWorkflows()) {
    const existing = await db.query.workflowTable.findFirst({
      where: and(
        eq(workflowTable.name, wf.name),
        eq(workflowTable.organizationId, organizationId),
      ),
      columns: { id: true },
    });

    if (existing) {
      await db
        .update(workflowTable)
        .set({
          definition: wf.definition,
          cronExpression: wf.cronExpression,
          description: wf.description,
        })
        .where(eq(workflowTable.id, existing.id));
    } else {
      await db.insert(workflowTable).values({
        ...wf,
        organizationId,
        isActive: true,
        executor: "hatchet",
      });
    }

    seeded++;
  }

  // biome-ignore lint/suspicious/noConsole: Seed script logging
  console.log(`Seeded ${seeded} cron workflows`);
}

export default seedCronWorkflows;
