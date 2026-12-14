import { and, eq, inArray } from "drizzle-orm";

import { workflowTable } from "lib/db/schema";

/**
 * How long the Bifrost job step keeps trying, in total: three attempts of at
 * most 30 seconds with 10 and 20 second waits between them
 */
export const BIFROST_JOB_TIMEOUT_MS = 150_000;

/**
 * Script for a code step that runs one of Bifrost's scheduled jobs: POST to
 * `/webhooks/jobs/<job>` with the jobs key, retrying a network error, 429, or
 * 5xx (the worker never retries a failed run itself). The job's own result is
 * the step output, so the run history shows what it did. Inputs come from the
 * platform template env (BIFROST_API_URL, BIFROST_JOBS_KEY); the key input's
 * name keeps it redacted in the step log
 */
const bifrostJobSource = (job: string): string =>
  [
    "const { bifrostApiUrl, jobsApiKey } = input;",
    `if (!bifrostApiUrl || !jobsApiKey) throw new Error('[bifrost-${job}] Bifrost jobs are not configured');`,
    "let lastError = '';",
    "for (let attempt = 1; attempt <= 3; attempt++) {",
    "  try {",
    `    const res = await fetch(bifrostApiUrl.replace(/\\/+$/, '') + '/webhooks/jobs/${job}', {`,
    "      method: 'POST',",
    "      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + jobsApiKey },",
    "      body: '{}',",
    "      signal: AbortSignal.timeout(30000),",
    "    });",
    "    if (res.ok) return await res.json();",
    "    lastError = 'status ' + res.status;",
    "    if (res.status !== 429 && res.status < 500) break;",
    "  } catch (err) {",
    "    lastError = (err && err.name) || 'network error';",
    "  }",
    "  if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 10000));",
    "}",
    `throw new Error('[bifrost-${job}] job failed: ' + lastError);`,
  ].join("\n");

/**
 * A platform cron workflow that runs one Bifrost scheduled job. `timezone` is
 * an IANA zone the expression is read in (the scheduler's `cronTimeZone`)
 */
const bifrostJobWorkflow = ({
  name,
  description,
  job,
  cronExpression,
  timezone,
}: {
  name: string;
  description: string;
  job: string;
  cronExpression: string;
  timezone: string;
}) => ({
  name,
  description,
  cronExpression,
  definition: {
    version: "1.0",
    settings: { timeout: "3m" },
    edges: [],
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
          source: bifrostJobSource(job),
          timeout: BIFROST_JOB_TIMEOUT_MS,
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
