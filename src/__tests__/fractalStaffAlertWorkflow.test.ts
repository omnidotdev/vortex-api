/**
 * fractal-staff-alert-send: Fractal operator alerts for Omni staff.
 *
 * A held project deletion, a failed backup, and a backup policy whose
 * scheduled backups have stalled are emailed to the platform workspace's
 * owners and admins, never to the workspace the alert is about.
 * These run the seeded step sources the way the worker's in-process sandbox
 * does, against a fake Gatekeeper, renderer, and Herald (whose idempotency
 * keys behave like the real ones), so the recipients, links, keys, and daily
 * cap asserted here are what production sends
 */

import { describe, expect, it } from "bun:test";

import { seedEventSchemas } from "lib/db/seeds/eventSchema.seed";
import {
  BACKUP_FAILURE_ALERTS_A_DAY,
  EMAIL_SUPPRESSION_KEY_REJECTED,
  FRACTAL_STAFF_ALERT_TYPES,
  WORKFLOW_EVENT_SOURCE,
  eventWorkflows,
} from "lib/db/seeds/eventWorkflows.seed";

type Step = {
  id: string;
  code?: { sandbox: string; inputs: Record<string, unknown>; source: string };
};

type Json = Record<string, unknown>;

const workflow = eventWorkflows.find(
  (w) => w.name === "fractal-staff-alert-send",
);
const customer = eventWorkflows.find((w) => w.name === "fractal-email-send");

const step = (id: string) =>
  (workflow?.definition.steps as Step[] | undefined)?.find((s) => s.id === id);

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const GATEKEEPER = "https://identity.test";
const FRACTAL = "https://fractal.test";
const HERALD = "https://herald.test";

/** A fake Gatekeeper, renderer, and Herald the step sources call */
class World {
  /** Members of each org, by org id */
  orgs: Record<string, { role: string; userId: string; email: string }[]> = {
    "platform-org": [
      { role: "owner", userId: "u-owner", email: "Owner@Omni.test" },
      { role: "member,admin", userId: "u-admin", email: "admin@omni.test" },
      { role: "member", userId: "u-member", email: "member@omni.test" },
    ],
    "org-acme": [
      { role: "owner", userId: "u-admin", email: "admin@omni.test" },
    ],
  };
  /** Workspace handles Gatekeeper knows, by slug */
  slugs: Record<string, string> = { acme: "org-acme" };
  /** Status Gatekeeper answers a slug lookup with instead, when set */
  slugStatus?: number;
  /** Status Herald answers a send with instead, when set */
  sendStatus?: number;
  /** Status the renderer answers with instead, when set */
  renderStatus?: number;
  /** Herald's messages, by idempotency key */
  messages = new Map<string, { id: string; to: string; subject: string }>();
  /** The emails Herald actually sent (not deduplicated) */
  delivered: { to: string; subject: string; html: string; key: string }[] = [];
  renders: Json[] = [];

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Json) : {};
    if (url.startsWith(`${GATEKEEPER}/api/organization/members?orgId=`)) {
      const orgId = decodeURIComponent(url.split("orgId=")[1]);
      return json({
        data: (this.orgs[orgId] ?? []).map((m) => ({
          role: m.role,
          userId: m.userId,
          user: { id: m.userId, email: m.email },
        })),
      });
    }
    if (url.startsWith(`${GATEKEEPER}/api/organization/by-slug/`)) {
      if (this.slugStatus) return json({ error: "down" }, this.slugStatus);
      const slug = decodeURIComponent(url.split("/by-slug/")[1]);
      const id = this.slugs[slug];
      return id ? json({ id, slug }) : json({ error: "not found" }, 404);
    }
    if (url === `${FRACTAL}/api/email/render`) {
      if (this.renderStatus) return json({ error: "nope" }, this.renderStatus);
      this.renders.push(body);
      const data = body.templateData as Json;
      const subject =
        body.templateId === "backup-failed"
          ? `Backup failed for ${data.serviceName} in ${data.namespace}`
          : body.templateId === "backup-stale"
            ? `Backups stalled for ${data.serviceName ?? data.resourceName} in ${data.namespace}`
            : body.templateId === "capacity-low"
              ? `Fractal ${data.pool} pool is ${data.level}`
              : `Deletion held for ${data.projectName}`;
      return json({
        subject,
        html: JSON.stringify({
          link: data.fractalUrl,
          lastToday: data.lastToday,
        }),
      });
    }
    if (url === `${HERALD}/messages`) {
      if (this.sendStatus) return json({ code: "refused" }, this.sendStatus);
      const key = String(body.idempotencyKey);
      const held = this.messages.get(key);
      if (held) return json({ id: held.id, status: "sent" });
      const message = {
        id: `msg-${this.messages.size + 1}`,
        to: String(body.to),
        subject: String(body.subject),
      };
      this.messages.set(key, message);
      this.delivered.push({
        to: message.to,
        subject: message.subject,
        html: String(body.html),
        key,
      });
      return json({ id: message.id, status: "sent" });
    }
    if (url.startsWith(`${HERALD}/messages/`)) {
      const id = decodeURIComponent(url.split("/messages/")[1]);
      const held = [...this.messages.values()].find((m) => m.id === id);
      return held ? json(held) : json({ error: "not found" }, 404);
    }
    return json({ error: `unexpected ${url}` }, 599);
  };

  /** Run a step's source as the worker's native sandbox does */
  run = async (id: string, input: Json) => {
    const fn = new AsyncFunction(
      "input",
      "trigger",
      "steps",
      "fetch",
      `"use strict";\n${step(id)?.code?.source ?? ""}`,
    );
    return (await fn(input, { data: {} }, {}, this.fetch)) as Json;
  };

  /** Run the whole workflow for an event, as both steps would */
  alert = async (event: Json) => {
    const data = (event.data ?? {}) as Json;
    const { recipients } = await this.run("resolve-staff", {
      staffOrgId: "platform-org",
      workspace: data.workspace ?? "",
      gatekeeperApiUrl: GATEKEEPER,
      orgSyncServiceToken: "org-sync-token",
    });
    return this.run("send-alert", {
      event,
      recipients,
      fractalAppUrl: FRACTAL,
      emailRenderSecret: "render-secret",
      heraldUrl: HERALD,
      heraldKey: "herald-key",
    });
  };
}

const heldEvent = (timestamp: string, data: Json = {}) => ({
  type: "fractal.project.deletion_held",
  source: "omni.fractal",
  timestamp,
  data: {
    resourceType: "project",
    resourceId: "prj-shop",
    namespace: "fractal-prj-shop",
    workspace: "acme",
    project: "shop",
    displayName: "Shop",
    deletionRequest: "req-1",
    reason: "BackupBlocked",
    message: "The final backup of db cannot start",
    heldSince: "2026-11-30T01:00:00Z",
    ...data,
  },
});

const backupEvent = (timestamp: string, service: string, data: Json = {}) => ({
  type: "fractal.backup.failed",
  source: "omni.fractal",
  timestamp,
  data: {
    resourceType: "backup",
    resourceId: `${service}-backup`,
    namespace: "fractal-prj-shop",
    service,
    source: "Postgres",
    trigger: "scheduled",
    destination: "s3://fractal-backups/x",
    workspace: "acme",
    project: "shop",
    displayName: "Shop",
    ...data,
  },
});

const staleEvent = (timestamp: string, service: string, data: Json = {}) => ({
  type: "fractal.backup.stale",
  source: "omni.fractal",
  timestamp,
  data: {
    policy: `${service}-backup-policy`,
    namespace: "fractal-prj-shop",
    service,
    source: "Postgres",
    lastSuccess: "2026-11-28T02:01:00Z",
    schedule: "0 2 * * *",
    workspace: "acme",
    project: "shop",
    displayName: "Shop",
    ...data,
  },
});

const capacityEvent = (timestamp: string, data: Json = {}) => ({
  type: "fractal.capacity.low",
  source: "omni.fractal",
  timestamp,
  data: {
    pool: "app",
    level: "low",
    reasons: ["5 free volume slots (low at 6)"],
    nodes: 4,
    volumeLimit: 64,
    volumesUsed: 59,
    freeSlots: 5,
    placeableSmall: 5,
    memoryRequestedPercent: 46,
    memoryUsedPercent: 47,
    memoryAllocatableGib: 53,
    asleepGameServers: 0,
    wakeReserve: 0,
    pendingVolumePods: 0,
    acceptingNewVolumes: true,
    acceptingNewDatabases: true,
    measuredAt: timestamp,
    ...data,
  },
});

const to = (world: World, email: string) =>
  world.delivered.filter((d) => d.to === email);

const html = (sent: { html: string }) =>
  JSON.parse(sent.html) as { link: string; lastToday: boolean };

describe("fractal-staff-alert-send seed", () => {
  it("routes the staff alert types from Fractal, and the suppression key alert from the worker, on type alone", () => {
    expect(workflow).toBeDefined();
    expect(workflow?.routes.map((r) => r.typePattern).sort()).toEqual(
      [...FRACTAL_STAFF_ALERT_TYPES, EMAIL_SUPPRESSION_KEY_REJECTED].sort(),
    );
    for (const route of workflow?.routes ?? []) {
      expect(route.sourcePattern).toBe(
        route.typePattern === EMAIL_SUPPRESSION_KEY_REJECTED
          ? WORKFLOW_EVENT_SOURCE
          : "omni.fractal",
      );
      // An alert whose project is unknown still goes out
      expect(route.celCondition).toBeNull();
    }
  });

  it("keeps staff alerts out of the customer notification route", () => {
    const route = customer?.routes.find((r) => r.typePattern === "fractal.*");
    for (const type of FRACTAL_STAFF_ALERT_TYPES) {
      expect(route?.celCondition).toContain(`event.type != "${type}"`);
    }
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
  const resolve = (world: World, workspace: string) =>
    world.run("resolve-staff", {
      staffOrgId: "platform-org",
      workspace,
      gatekeeperApiUrl: GATEKEEPER,
      orgSyncServiceToken: "org-sync-token",
    });

  it("are the platform workspace's owners and admins, marked when in the alert's workspace", async () => {
    const { recipients } = await resolve(new World(), "Acme");
    expect(recipients).toEqual([
      { email: "owner@omni.test", member: false },
      { email: "admin@omni.test", member: true },
    ]);
  });

  it("are no one's members when the workspace is unknown or not named", async () => {
    for (const workspace of ["ghost", ""]) {
      const { recipients } = await resolve(new World(), workspace);
      expect(
        (recipients as { member: boolean }[]).every((r) => !r.member),
      ).toBe(true);
    }
  });

  it("fail the run when Gatekeeper cannot answer or names no one", async () => {
    const down = new World();
    down.slugStatus = 503;
    await expect(resolve(down, "acme")).rejects.toThrow(
      "workspace lookup failed: 503",
    );
    const empty = new World();
    empty.orgs["platform-org"] = [
      { role: "member", userId: "u-1", email: "m@omni.test" },
    ];
    await expect(resolve(empty, "acme")).rejects.toThrow("no owner or admin");
    await expect(
      new World().run("resolve-staff", {
        staffOrgId: "",
        gatekeeperApiUrl: GATEKEEPER,
        orgSyncServiceToken: "t",
      }),
    ).rejects.toThrow("not configured");
  });
});

describe("held deletion alert", () => {
  it("links the project's page only for staff in its workspace", async () => {
    const world = new World();
    expect((await world.alert(heldEvent("2026-11-30T13:00:00Z"))).sent).toBe(2);
    const [member] = to(world, "admin@omni.test");
    const [other] = to(world, "owner@omni.test");
    expect(html(member).link).toBe("https://fractal.test/@acme/shop");
    expect(html(other).link).toBe("");
    // Every email names where the project is in the cluster
    for (const render of world.renders) {
      expect(render.templateData).toMatchObject({
        projectName: "Shop",
        workspace: "acme",
        namespace: "fractal-prj-shop",
        resourceName: "prj-shop",
        heldSince: "2026-11-30T01:00:00Z",
      });
    }
  });

  it("sends each recipient one email per day of the hold", async () => {
    const world = new World();
    for (const at of [
      "2026-11-30T01:05:00Z",
      "2026-11-30T23:59:00Z",
      "2026-12-01T00:59:00Z",
    ]) {
      await world.alert(heldEvent(at));
    }
    expect(to(world, "admin@omni.test").map((d) => d.key)).toEqual([
      "fractal.project.deletion_held:prj-shop:req-1:day-0:admin@omni.test",
    ]);
    await world.alert(heldEvent("2026-12-01T01:05:00Z"));
    expect(to(world, "admin@omni.test").map((d) => d.key)).toEqual([
      "fractal.project.deletion_held:prj-shop:req-1:day-0:admin@omni.test",
      "fractal.project.deletion_held:prj-shop:req-1:day-1:admin@omni.test",
    ]);
  });

  it("still goes out, naming its namespace, when it names no workspace", async () => {
    const world = new World();
    await world.alert(
      heldEvent("2026-11-30T13:00:00Z", {
        workspace: undefined,
        project: undefined,
        displayName: undefined,
        heldSince: null,
      }),
    );
    expect(world.delivered).toHaveLength(2);
    expect(world.delivered.every((d) => html(d).link === "")).toBe(true);
    expect(world.renders[0].templateData).toMatchObject({
      namespace: "fractal-prj-shop",
      resourceName: "prj-shop",
    });
    expect(world.delivered[0].key).toBe(
      "fractal.project.deletion_held:prj-shop:req-1:2026-11-30:owner@omni.test",
    );
  });
});

describe("failed backup alerts", () => {
  const day = "2026-11-30T13:00:00Z";

  it("link the service page only for staff in its workspace", async () => {
    const world = new World();
    await world.alert(backupEvent(day, "db"));
    expect(html(to(world, "admin@omni.test")[0]).link).toBe(
      "https://fractal.test/@acme/shop/services/db",
    );
    expect(html(to(world, "owner@omni.test")[0]).link).toBe("");
    expect(world.renders[0].templateData).toMatchObject({
      serviceName: "db",
      namespace: "fractal-prj-shop",
      resourceName: "db-backup",
      source: "Postgres",
    });
  });

  it(`stop at ${BACKUP_FAILURE_ALERTS_A_DAY} a day per recipient, the last one saying so`, async () => {
    const world = new World();
    const results = [];
    for (let n = 1; n <= 7; n++) {
      results.push(await world.alert(backupEvent(day, `svc-${n}`)));
    }
    for (const email of ["owner@omni.test", "admin@omni.test"]) {
      const sent = to(world, email);
      expect(sent.map((d) => d.subject)).toEqual(
        [1, 2, 3, 4, 5].map(
          (n) => `Backup failed for svc-${n} in fractal-prj-shop`,
        ),
      );
      expect(sent.map((d) => html(d).lastToday)).toEqual([
        false,
        false,
        false,
        false,
        true,
      ]);
      expect(sent.map((d) => d.key)).toEqual(
        [1, 2, 3, 4, 5].map(
          (n) => `fractal.backup.failed:2026-11-30:${n}:${email}`,
        ),
      );
    }
    expect(results.slice(5).map((r) => r.capped)).toEqual([2, 2]);
  });

  it("send nothing new for a retry or the same service failing again", async () => {
    const world = new World();
    await world.alert(backupEvent(day, "db"));
    await world.alert(backupEvent(day, "cache"));
    // A retried run of the first alert, and the first service failing again
    await world.alert(backupEvent(day, "db"));
    await world.alert(backupEvent("2026-11-30T18:00:00Z", "db"));
    expect(to(world, "owner@omni.test").map((d) => d.subject)).toEqual([
      "Backup failed for db in fractal-prj-shop",
      "Backup failed for cache in fractal-prj-shop",
    ]);
  });

  it("start over the next UTC day", async () => {
    const world = new World();
    for (let n = 1; n <= 6; n++)
      await world.alert(backupEvent(day, `svc-${n}`));
    await world.alert(backupEvent("2026-12-01T00:10:00Z", "svc-6"));
    expect(to(world, "owner@omni.test").at(-1)?.key).toBe(
      "fractal.backup.failed:2026-12-01:1:owner@omni.test",
    );
  });

  it("pass on why the backup failed", async () => {
    const world = new World();
    await world.alert(
      backupEvent(day, "db", {
        message: "The backup took longer than its time limit.",
      }),
    );
    expect(world.renders[0].templateData).toMatchObject({
      reason: "The backup took longer than its time limit.",
    });
  });

  it("still go out, naming the namespace, when the project is unknown", async () => {
    const world = new World();
    await world.alert(
      backupEvent(day, "db", {
        workspace: undefined,
        project: undefined,
        displayName: undefined,
      }),
    );
    expect(world.delivered).toHaveLength(2);
    expect(world.delivered.every((d) => html(d).link === "")).toBe(true);
    expect(world.renders[0].templateData).toMatchObject({
      namespace: "fractal-prj-shop",
      resourceName: "db-backup",
    });
  });
});

describe("stalled backup alerts", () => {
  const day = "2026-11-30T13:00:00Z";

  it("link the service page only for staff in its workspace, naming the policy", async () => {
    const world = new World();
    expect((await world.alert(staleEvent(day, "db"))).sent).toBe(2);
    expect(html(to(world, "admin@omni.test")[0]).link).toBe(
      "https://fractal.test/@acme/shop/services/db",
    );
    expect(html(to(world, "owner@omni.test")[0]).link).toBe("");
    expect(world.renders[0]).toMatchObject({
      templateId: "backup-stale",
      templateData: {
        serviceName: "db",
        projectName: "Shop",
        workspace: "acme",
        source: "Postgres",
        namespace: "fractal-prj-shop",
        resourceName: "db-backup-policy",
        lastSuccess: "2026-11-28T02:01:00Z",
        schedule: "0 2 * * *",
      },
    });
  });

  it(`stop at ${BACKUP_FAILURE_ALERTS_A_DAY} a day per recipient, apart from failed backups`, async () => {
    const world = new World();
    for (let n = 1; n <= BACKUP_FAILURE_ALERTS_A_DAY; n++) {
      await world.alert(backupEvent(day, `svc-${n}`));
    }
    for (let n = 1; n <= 7; n++) {
      await world.alert(staleEvent(day, `svc-${n}`));
    }
    const stalled = to(world, "owner@omni.test").filter((d) =>
      d.subject.startsWith("Backups stalled"),
    );
    expect(stalled.map((d) => d.key)).toEqual(
      [1, 2, 3, 4, 5].map(
        (n) => `fractal.backup.stale:2026-11-30:${n}:owner@omni.test`,
      ),
    );
    expect(stalled.map((d) => html(d).lastToday)).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
  });

  it("send a policy that stays stalled once a UTC day", async () => {
    const world = new World();
    await world.alert(staleEvent(day, "db"));
    await world.alert(staleEvent("2026-11-30T19:00:00Z", "db"));
    expect(to(world, "owner@omni.test")).toHaveLength(1);
    await world.alert(staleEvent("2026-12-01T01:00:00Z", "db"));
    expect(to(world, "owner@omni.test").map((d) => d.key)).toEqual([
      "fractal.backup.stale:2026-11-30:1:owner@omni.test",
      "fractal.backup.stale:2026-12-01:1:owner@omni.test",
    ]);
  });

  it("still go out, naming the policy, from an operator that sends no service or project", async () => {
    const world = new World();
    await world.alert(
      staleEvent(day, "db", {
        service: undefined,
        source: undefined,
        workspace: undefined,
        project: undefined,
        displayName: undefined,
      }),
    );
    expect(world.delivered).toHaveLength(2);
    expect(world.delivered.every((d) => html(d).link === "")).toBe(true);
    expect(world.delivered[0].subject).toBe(
      "Backups stalled for db-backup-policy in fractal-prj-shop",
    );
  });

  it("are a registered event that never carries the key that routes to customers", async () => {
    let rows: { name: string; source: string; payloadSchema: Json }[] = [];
    await seedEventSchemas(
      {
        insert: () => ({
          values: (values: typeof rows) => {
            rows = values;
            return { onConflictDoUpdate: async () => undefined };
          },
        }),
      },
      "platform-org",
    );
    const stale = rows.find((r) => r.name === "fractal.backup.stale");
    expect(stale?.source).toBe("omni.fractal");
    expect(stale?.payloadSchema).toMatchObject({
      required: ["policy", "namespace", "lastSuccess", "schedule"],
      additionalProperties: false,
    });
    const properties = Object.keys(stale?.payloadSchema.properties as Json);
    expect(properties).toContain("service");
    expect(properties).not.toContain("owner");
    const failed = rows.find((r) => r.name === "fractal.backup.failed");
    expect(Object.keys(failed?.payloadSchema.properties as Json)).toContain(
      "message",
    );
  });
});

describe("capacity alerts", () => {
  it("email each staff recipient once a UTC day per pool and level, and again when a pool goes from low to full", async () => {
    const world = new World();
    for (const at of ["2026-12-13T01:00:00Z", "2026-12-13T09:00:00Z"]) {
      await world.alert(capacityEvent(at));
    }
    await world.alert(capacityEvent("2026-12-13T10:00:00Z", { level: "full" }));
    await world.alert(capacityEvent("2026-12-13T11:00:00Z", { level: "full" }));
    await world.alert(
      capacityEvent("2026-12-13T12:00:00Z", { pool: "database" }),
    );
    await world.alert(capacityEvent("2026-12-14T01:00:00Z", { level: "full" }));
    expect(to(world, "admin@omni.test").map((d) => d.key)).toEqual([
      "fractal.capacity.low:app:low:2026-12-13:admin@omni.test",
      "fractal.capacity.low:app:full:2026-12-13:admin@omni.test",
      "fractal.capacity.low:database:low:2026-12-13:admin@omni.test",
      "fractal.capacity.low:app:full:2026-12-14:admin@omni.test",
    ]);
    // The platform workspace's owners and admins only, never a member
    expect(to(world, "member@omni.test")).toHaveLength(0);
    expect(to(world, "owner@omni.test")).toHaveLength(4);
  });

  it("name the pool and its numbers but link no dashboard page, since they belong to no workspace", async () => {
    const world = new World();
    await world.alert(capacityEvent("2026-12-13T01:00:00Z"));
    expect(world.delivered.every((d) => html(d).link === "")).toBe(true);
    expect(world.renders[0]).toMatchObject({
      templateId: "capacity-low",
      templateData: {
        pool: "app",
        level: "low",
        reasons: ["5 free volume slots (low at 6)"],
        freeSlots: 5,
        acceptingNewVolumes: true,
      },
    });
    expect(world.delivered[0].subject).toBe("Fractal app pool is low");
  });

  it("are registered with a schema that carries no owner", async () => {
    let rows: { name: string; source: string; payloadSchema: Json }[] = [];
    await seedEventSchemas(
      {
        insert: () => ({
          values: (values: typeof rows) => {
            rows = values;
            return { onConflictDoUpdate: async () => undefined };
          },
        }),
      },
      "platform-org",
    );
    const low = rows.find((r) => r.name === "fractal.capacity.low");
    expect(low?.source).toBe("omni.fractal");
    expect(low?.payloadSchema).toMatchObject({
      required: ["pool", "level", "reasons", "freeSlots"],
      additionalProperties: false,
    });
    const properties = Object.keys(low?.payloadSchema.properties as Json);
    expect(properties).not.toContain("owner");
    expect(properties).not.toContain("workspace");
    // Every field the operator sends is declared, so the event validates
    for (const key of Object.keys(capacityEvent("2026-12-13T01:00:00Z").data)) {
      expect(properties).toContain(key);
    }
  });
});

describe("suppression key alert", () => {
  const keyRejected = (timestamp: string, status = 401) => ({
    type: EMAIL_SUPPRESSION_KEY_REJECTED,
    source: WORKFLOW_EVENT_SOURCE,
    timestamp,
    data: { status },
  });

  it("emails each staff recipient once a UTC day, however often the lookup is refused", async () => {
    const world = new World();
    for (const at of [
      "2026-11-30T00:01:00Z",
      "2026-11-30T09:00:00Z",
      "2026-11-30T23:59:00Z",
    ]) {
      await world.alert(keyRejected(at));
    }
    await world.alert(keyRejected("2026-11-30T12:00:00Z", 403));
    for (const email of ["owner@omni.test", "admin@omni.test"]) {
      expect(to(world, email).map((d) => d.key)).toEqual([
        `${EMAIL_SUPPRESSION_KEY_REJECTED}:2026-11-30:${email}`,
      ]);
    }

    await world.alert(keyRejected("2026-12-01T00:00:00Z"));
    expect(to(world, "owner@omni.test").map((d) => d.key)).toEqual([
      `${EMAIL_SUPPRESSION_KEY_REJECTED}:2026-11-30:owner@omni.test`,
      `${EMAIL_SUPPRESSION_KEY_REJECTED}:2026-12-01:owner@omni.test`,
    ]);
  });

  it("says what is wrong, that Herald still protects recipients, and what to check, without rendering", async () => {
    const world = new World();
    await world.alert(keyRejected("2026-11-30T13:00:00Z"));

    expect(world.renders).toHaveLength(0);
    const [sent] = to(world, "owner@omni.test");
    expect(sent.subject).toContain("suppression check");
    for (const text of [
      "VORTEX_API_KEY",
      "EMAIL_SUPPRESSION_LOOKUP_KEY",
      "vortex-email-suppression",
      "Herald's own suppressions",
      "mailto:support@omni.dev",
    ]) {
      expect(sent.html).toContain(text);
    }
    // The same fixed email for everyone: no recipient's address in it
    for (const d of world.delivered) {
      expect(d.html).toBe(sent.html);
      expect(d.html).not.toContain("@omni.test");
    }
  });

  it("retries the run when Herald is unavailable", async () => {
    const world = new World();
    world.sendStatus = 503;
    await expect(
      world.alert(keyRejected("2026-11-30T13:00:00Z")),
    ).rejects.toThrow("2 sends failed, retrying");
  });

  it("is a registered event whose payload allows nothing but the status", async () => {
    let rows: { name: string; source: string; payloadSchema: Json }[] = [];
    await seedEventSchemas(
      {
        insert: () => ({
          values: (values: typeof rows) => {
            rows = values;
            return { onConflictDoUpdate: async () => undefined };
          },
        }),
      },
      "platform-org",
    );
    const registered = rows.find(
      (r) => r.name === EMAIL_SUPPRESSION_KEY_REJECTED,
    );
    expect(registered?.source).toBe(WORKFLOW_EVENT_SOURCE);
    expect(registered?.payloadSchema).toMatchObject({
      required: ["status"],
      additionalProperties: false,
    });
    expect(Object.keys(registered?.payloadSchema.properties as Json)).toEqual([
      "status",
    ]);
  });
});

describe("delivery failures", () => {
  const event = backupEvent("2026-11-30T13:00:00Z", "db");

  it("retry the run when Herald is unavailable", async () => {
    const world = new World();
    world.sendStatus = 503;
    await expect(world.alert(event)).rejects.toThrow(
      "2 sends failed, retrying",
    );
  });

  it("do not retry an address Herald refuses", async () => {
    const world = new World();
    world.sendStatus = 422;
    expect((await world.alert(event)).sent).toBe(0);
  });

  it("fail the run when the email cannot be rendered", async () => {
    const world = new World();
    world.renderStatus = 400;
    await expect(world.alert(event)).rejects.toThrow("render failed: 400");
  });

  it("ignore an event that is not a staff alert", async () => {
    const world = new World();
    const result = await world.run("send-alert", {
      event: { type: "fractal.service.crashed", timestamp: "", data: {} },
      recipients: [{ email: "owner@omni.test", member: true }],
      fractalAppUrl: FRACTAL,
      emailRenderSecret: "s",
      heraldUrl: HERALD,
      heraldKey: "k",
    });
    expect(result).toEqual({ sent: 0, reason: "not a staff alert" });
    expect(world.delivered).toHaveLength(0);
  });
});
