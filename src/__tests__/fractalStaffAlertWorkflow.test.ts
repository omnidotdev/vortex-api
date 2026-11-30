/**
 * fractal-staff-alert-send: Fractal operator alerts for Omni staff.
 *
 * A held project deletion and a failed backup are emailed to the platform
 * workspace's owners and admins, never to the workspace the alert is about.
 * These run the seeded step sources the way the worker's in-process sandbox
 * does, against a stubbed fetch, so the recipients, links, and idempotency
 * keys asserted here are what production sends
 */

import { describe, expect, it } from "bun:test";

import {
  FRACTAL_STAFF_ALERT_TYPES,
  eventWorkflows,
} from "lib/db/seeds/eventWorkflows.seed";

type Step = {
  id: string;
  code?: { sandbox: string; inputs: Record<string, unknown>; source: string };
};

type Call = { url: string; init?: RequestInit };

const workflow = eventWorkflows.find(
  (w) => w.name === "fractal-staff-alert-send",
);
const customer = eventWorkflows.find((w) => w.name === "fractal-email-send");

const step = (id: string) =>
  (workflow?.definition.steps as Step[] | undefined)?.find((s) => s.id === id);

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

/** Run a step's source as the worker's native sandbox does */
const run = async (
  id: string,
  input: Record<string, unknown>,
  respond: (call: Call) => Response,
) => {
  const source = step(id)?.code?.source ?? "";
  const calls: Call[] = [];
  const fetchStub = async (url: string, init?: RequestInit) => {
    const call = { url: String(url), init };
    calls.push(call);
    return respond(call);
  };
  const fn = new AsyncFunction(
    "input",
    "trigger",
    "steps",
    "fetch",
    `"use strict";\n${source}`,
  );
  const result = (await fn(input, { data: {} }, {}, fetchStub)) as Record<
    string,
    unknown
  >;
  return { result, calls };
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const bodyOf = (call: Call) =>
  JSON.parse(String(call.init?.body ?? "{}")) as Record<string, unknown>;

const staffInput = {
  staffOrgId: "platform-org",
  gatekeeperApiUrl: "https://identity.test",
  orgSyncServiceToken: "org-sync-token",
};

const sendInput = {
  recipients: ["staff@omni.test"],
  fractalAppUrl: "https://fractal.test",
  emailRenderSecret: "render-secret",
  heraldUrl: "https://herald.test",
  heraldKey: "herald-key",
};

const heldEvent = (timestamp: string, heldSince: string | null) => ({
  type: "fractal.project.deletion_held",
  source: "omni.fractal",
  timestamp,
  data: {
    resourceType: "project",
    resourceId: "prj-shop",
    namespace: "fractal-prj-shop",
    workspace: "Acme",
    project: "shop",
    displayName: "Shop",
    deletionRequest: "req-1",
    reason: "BackupBlocked",
    message: "The final backup of db cannot start",
    heldSince,
  },
});

const backupEvent = (timestamp: string, service = "db") => ({
  type: "fractal.backup.failed",
  source: "omni.fractal",
  timestamp,
  data: {
    resourceType: "backup",
    resourceId: `${service}-backup-1`,
    namespace: "fractal-prj-shop",
    service,
    source: "Postgres",
    trigger: "scheduled",
    destination: "s3://fractal-backups/shop/db/1.dump",
    workspace: "acme",
    project: "shop",
    displayName: "Shop",
  },
});

/** Answer the render with a fixed email and every Herald send with a 200 */
const delivered = (call: Call) =>
  call.url.endsWith("/api/email/render")
    ? json({ subject: "Deletion held for Shop (@acme)", html: "<p>held</p>" })
    : json({ id: "msg-1", status: "sent" });

const sends = (calls: Call[]) =>
  calls.filter((c) => c.url === "https://herald.test/messages").map(bodyOf);

describe("fractal-staff-alert-send seed", () => {
  it("is seeded and routes exactly the staff alert types from Fractal", () => {
    expect(workflow).toBeDefined();
    expect(workflow?.routes.map((r) => r.typePattern).sort()).toEqual(
      [...FRACTAL_STAFF_ALERT_TYPES].sort(),
    );
    for (const route of workflow?.routes ?? []) {
      expect(route.sourcePattern).toBe("omni.fractal");
      // Only an alert that can link the project's dashboard page is sent
      expect(route.celCondition).toContain("has(event.data.workspace)");
      expect(route.celCondition).toContain("has(event.data.project)");
    }
  });

  it("keeps staff alerts out of the customer notification route", () => {
    const route = customer?.routes.find((r) => r.typePattern === "fractal.*");
    for (const type of FRACTAL_STAFF_ALERT_TYPES) {
      expect(route?.celCondition).toContain(`event.type != "${type}"`);
    }
    // The customer emails still need an owner and still skip deploys
    expect(route?.celCondition).toContain("has(event.data.owner)");
    expect(route?.celCondition).toContain(
      'event.type != "fractal.deploy.succeeded"',
    );
  });

  it("runs in-process with only whitelisted worker env", () => {
    for (const id of ["resolve-staff", "send-alert"]) {
      expect(step(id)?.code?.sandbox).toBe("native");
    }
    const env = JSON.stringify([
      step("resolve-staff")?.code?.inputs,
      step("send-alert")?.code?.inputs,
    ]).match(/env\.[A-Z_]+/g);
    expect(new Set(env)).toEqual(
      new Set([
        "env.AUTH_API_URL",
        "env.ORG_SYNC_SERVICE_TOKEN",
        "env.FRACTAL_APP_URL",
        "env.EMAIL_RENDER_SECRET",
        "env.HERALD_API_URL",
        "env.HERALD_API_KEY",
      ]),
    );
  });
});

describe("staff recipients", () => {
  const members = json({
    data: [
      { role: "owner", user: { email: "Owner@Omni.test" } },
      { role: "admin", user: { email: "admin@omni.test" } },
      { role: "member,admin", user: { email: "both@omni.test" } },
      { role: "member", user: { email: "member@omni.test" } },
      { role: "owner", user: { email: "owner@omni.test" } },
      { role: "admin", user: { email: "" } },
    ],
  });

  it("are the platform workspace's owners and admins, never the alerted workspace", async () => {
    const { result, calls } = await run("resolve-staff", staffInput, () =>
      members.clone(),
    );
    expect(result.recipients).toEqual([
      "owner@omni.test",
      "admin@omni.test",
      "both@omni.test",
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "https://identity.test/api/organization/members?orgId=platform-org",
    );
    const headers = calls[0].init?.headers as
      | Record<string, string>
      | undefined;
    expect(headers?.Authorization).toBe("Bearer org-sync-token");
  });

  it("fail the run when the roster cannot be read or names no one", async () => {
    await expect(
      run("resolve-staff", staffInput, () => json({ error: "down" }, 503)),
    ).rejects.toThrow("staff lookup failed: 503");
    await expect(
      run("resolve-staff", staffInput, () =>
        json({ data: [{ role: "member", user: { email: "m@omni.test" } }] }),
      ),
    ).rejects.toThrow("no owner or admin");
    await expect(
      run("resolve-staff", { ...staffInput, staffOrgId: "" }, () => json({})),
    ).rejects.toThrow("not configured");
  });
});

describe("held deletion alert", () => {
  it("renders once and links the project's dashboard page", async () => {
    const { result, calls } = await run(
      "send-alert",
      {
        ...sendInput,
        recipients: ["a@omni.test", "b@omni.test"],
        event: heldEvent("2026-11-30T13:00:00Z", "2026-11-30T01:00:00Z"),
      },
      delivered,
    );
    expect(result.sent).toBe(2);
    const renders = calls.filter((c) => c.url.endsWith("/api/email/render"));
    expect(renders).toHaveLength(1);
    expect(bodyOf(renders[0])).toEqual({
      templateId: "project-deletion-held",
      templateData: {
        projectName: "Shop",
        workspace: "Acme",
        message: "The final backup of db cannot start",
        heldSince: "2026-11-30T01:00:00Z",
        fractalUrl: "https://fractal.test/@acme/shop",
      },
    });
    expect(sends(calls).map((s) => s.to)).toEqual([
      "a@omni.test",
      "b@omni.test",
    ]);
    for (const send of sends(calls)) {
      expect(send.from).toBe("Fractal <fractal@send.omni.dev>");
      expect(send.subject).toBe("Deletion held for Shop (@acme)");
      expect(send.html).toBe("<p>held</p>");
    }
  });

  it("sends each recipient one email per day of the hold", async () => {
    const keyAt = async (timestamp: string) => {
      const { calls } = await run(
        "send-alert",
        { ...sendInput, event: heldEvent(timestamp, "2026-11-30T01:00:00Z") },
        delivered,
      );
      return sends(calls)[0].idempotencyKey;
    };
    const first = await keyAt("2026-11-30T01:05:00Z");
    expect(first).toBe(
      "fractal.project.deletion_held:prj-shop:req-1:day-0:staff@omni.test",
    );
    // An operator restart re-raising the alert the same hold day reuses it
    expect(await keyAt("2026-11-30T23:59:00Z")).toBe(first);
    expect(await keyAt("2026-12-01T00:59:00Z")).toBe(first);
    // The next day's alert is a new email
    expect(await keyAt("2026-12-01T01:05:00Z")).toBe(
      "fractal.project.deletion_held:prj-shop:req-1:day-1:staff@omni.test",
    );
  });

  it("falls back to the UTC day when the hold start is unknown", async () => {
    const { calls } = await run(
      "send-alert",
      { ...sendInput, event: heldEvent("2026-11-30T13:00:00Z", null) },
      delivered,
    );
    expect(sends(calls)[0].idempotencyKey).toBe(
      "fractal.project.deletion_held:prj-shop:req-1:2026-11-30:staff@omni.test",
    );
  });
});

describe("failed backup alert", () => {
  it("links the service page and throttles to one email per service a day", async () => {
    const { calls } = await run(
      "send-alert",
      { ...sendInput, event: backupEvent("2026-11-30T13:00:00Z") },
      delivered,
    );
    const render = bodyOf(
      calls.find((c) => c.url.endsWith("/api/email/render")) as Call,
    );
    expect(render.templateId).toBe("backup-failed");
    expect(render.templateData).toEqual({
      serviceName: "db",
      projectName: "Shop",
      workspace: "acme",
      trigger: "scheduled",
      source: "Postgres",
      fractalUrl: "https://fractal.test/@acme/shop/services/db",
    });
    expect(sends(calls)[0].idempotencyKey).toBe(
      "fractal.backup.failed:fractal-prj-shop:db:2026-11-30:staff@omni.test",
    );
  });

  it("links the project page when no service owns the backup", async () => {
    const { calls } = await run(
      "send-alert",
      { ...sendInput, event: backupEvent("2026-11-30T13:00:00Z", "") },
      delivered,
    );
    const render = bodyOf(
      calls.find((c) => c.url.endsWith("/api/email/render")) as Call,
    );
    expect((render.templateData as Record<string, unknown>).fractalUrl).toBe(
      "https://fractal.test/@acme/shop",
    );
  });
});

describe("delivery failures", () => {
  it("retries the run when Herald is unavailable", async () => {
    await expect(
      run(
        "send-alert",
        { ...sendInput, event: backupEvent("2026-11-30T13:00:00Z") },
        (call) =>
          call.url.endsWith("/api/email/render")
            ? delivered(call)
            : json({ error: "unavailable" }, 503),
      ),
    ).rejects.toThrow("1 sends failed, retrying");
  });

  it("does not retry an address Herald refuses", async () => {
    const { result } = await run(
      "send-alert",
      { ...sendInput, event: backupEvent("2026-11-30T13:00:00Z") },
      (call) =>
        call.url.endsWith("/api/email/render")
          ? delivered(call)
          : json({ error: "suppressed", code: "suppressed" }, 422),
    );
    expect(result.sent).toBe(0);
  });

  it("fails the run when the email cannot be rendered", async () => {
    await expect(
      run(
        "send-alert",
        { ...sendInput, event: backupEvent("2026-11-30T13:00:00Z") },
        () => json({ error: "Unknown templateId" }, 400),
      ),
    ).rejects.toThrow("render failed: 400");
  });

  it("ignores an event that is not a staff alert", async () => {
    const { result, calls } = await run(
      "send-alert",
      {
        ...sendInput,
        event: { type: "fractal.service.crashed", timestamp: "", data: {} },
      },
      delivered,
    );
    expect(result).toEqual({ sent: 0, reason: "not a staff alert" });
    expect(calls).toHaveLength(0);
  });
});
