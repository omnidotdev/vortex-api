/**
 * fractal-email-send seed guardrails.
 *
 * The Fractal notification workflow must email only actionable failure events
 * (build.failed, service.crashed, service.resource_warning). deploy.succeeded is
 * routine success with no Herald template: routing it produced a 400
 * ("Unknown templateId: deploy-succeeded") on every fleet deploy and spawned a
 * needless workflow run per event. These assertions pin that deploy.succeeded is
 * dropped at the routing layer AND that no render branch references the missing
 * template, so a future edit cannot silently re-introduce the storm.
 *
 * The send step also checks every recipient against the Vortex suppression
 * list first. It runs here the way the worker's in-process sandbox runs it,
 * against a fake suppression lookup, renderer, and Herald, so the recipients,
 * retries, and fallbacks asserted below are what production does. Its timers
 * run on a virtual clock, so the 30 second retry window takes no real time
 */

import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";

import {
  EMAIL_SUPPRESSION_KEY_REJECTED,
  FRACTAL_EMAIL_CATEGORIES,
  SEND_FRACTAL_EMAIL_TIMEOUT_MS,
  SUPPRESSION_LOOKUP_WINDOW_MS,
  eventWorkflows,
} from "lib/db/seeds/eventWorkflows.seed";
import {
  EMAIL_SUPPRESSION_LOOKUP_PATH,
  MAX_EMAIL_LENGTH,
  MAX_EMAIL_SUPPRESSION_LOOKUP,
} from "lib/email/suppression";

type Step = {
  id: string;
  code?: {
    sandbox: string;
    inputs: Record<string, unknown>;
    source: string;
    timeout?: number;
  };
};

type Json = Record<string, unknown>;

const def = eventWorkflows.find((w) => w.name === "fractal-email-send");

const sendStep = (def?.definition.steps as Step[] | undefined)?.find(
  (s) => s.id === "send-emails",
);

const resolveStep = (def?.definition.steps as Step[] | undefined)?.find(
  (s) => s.id === "resolve-members",
);

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const VORTEX = "http://vortex-api.test:4000";
const FRACTAL = "https://fractal.test";
const HERALD = "https://herald.test";
const LOOKUP_KEY = "lookup-key";

/** What the worker resolves the send step's inputs to for a crash event */
const crashInput = (input: Json = {}): Json => ({
  recipients: ["owner@acme.test", "Blocked@Acme.test "],
  eventType: "fractal.service.crashed",
  service: "web",
  project: "shop",
  owner: "Acme",
  phase: "CrashLoopBackOff",
  image: "registry.test/shop-web:abc123",
  commit: "abc123",
  memory_limit: "",
  memory_usage: "",
  domain: "",
  deadline: "",
  fractalAppUrl: FRACTAL,
  emailRenderSecret: "render-secret",
  heraldUrl: HERALD,
  heraldKey: "herald-key",
  heraldSender: "orders@send.omni.dev",
  senderAddress: "",
  vortexApiUrl: VORTEX,
  vortexApiKey: LOOKUP_KEY,
  ...input,
});

/** A fake suppression lookup, renderer, and Herald the step calls */
class Mailroom {
  /** Virtual time (ms): the step's `setTimeout` advances it at once */
  now = 0;
  /** The Vortex suppression list (normalized addresses) */
  list = new Set(["blocked@acme.test"]);
  /** Statuses the lookup answers with, one per call, before answering normally */
  lookupStatuses: number[] = [];
  /** How many lookups fail as network errors first */
  lookupNetworkErrors = 0;
  /** The lookup answers `downStatus` (or a network error) until this time */
  downUntil = 0;
  downStatus: number | "network" = 404;
  /** A body the lookup answers with instead of the list, when set */
  lookupBody?: unknown;
  lookups: { emails: string[]; authorization: string | null; at: number }[] =
    [];
  renders: Json[] = [];
  sent: { to: string; idempotencyKey: string }[] = [];
  /** Every body posted to Herald, as sent */
  heraldBodies: Json[] = [];
  /** Recipients who unsubscribed from every category: Herald skips them */
  unsubscribed = new Set<string>();

  setTimeout = (callback: () => void, ms = 0) => {
    this.now += Math.max(0, ms);
    callback();
    return 0;
  };

  clock = { now: () => this.now };

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Json) : {};
    if (url === `${VORTEX}${EMAIL_SUPPRESSION_LOOKUP_PATH}`) {
      const emails = body.emails as string[];
      this.lookups.push({
        emails,
        authorization: new Headers(init?.headers).get("authorization"),
        at: this.now,
      });
      if (this.now < this.downUntil) {
        if (this.downStatus === "network") throw new TypeError("fetch failed");
        return json({ error: "unavailable" }, this.downStatus);
      }
      if (this.lookupNetworkErrors > 0) {
        this.lookupNetworkErrors--;
        throw new TypeError("fetch failed");
      }
      const status = this.lookupStatuses.shift();
      if (status) return json({ error: "unavailable" }, status);
      if (this.lookupBody !== undefined) return json(this.lookupBody);
      return json({ suppressed: emails.filter((e) => this.list.has(e)) });
    }
    if (url === `${FRACTAL}/api/email/render`) {
      this.renders.push(body);
      return json({ subject: "web crashed", html: "<p>web crashed</p>" });
    }
    if (url === `${HERALD}/messages`) {
      this.heraldBodies.push(body);
      // Herald answers a categorized send to someone who unsubscribed from it
      // with a skip, not an error
      if (body.category && this.unsubscribed.has(String(body.to)))
        return json({
          id: null,
          status: "skipped",
          reason: "category_unsubscribed",
        });
      this.sent.push({
        to: String(body.to),
        idempotencyKey: String(body.idempotencyKey),
      });
      return json({ id: `msg-${this.sent.length}`, status: "queued" });
    }
    return json({ error: `unexpected ${url}` }, 599);
  };

  /**
   * Run the send step as the worker's native sandbox does, with its timers on
   * the virtual clock (the extra parameters shadow the globals)
   */
  send = async (input: Json = {}) => {
    const fn = new AsyncFunction(
      "input",
      "trigger",
      "steps",
      "fetch",
      "setTimeout",
      "Date",
      `"use strict";\n${sendStep?.code?.source ?? ""}`,
    );
    return (await fn(
      crashInput(input),
      { data: {} },
      {},
      this.fetch,
      this.setTimeout,
      this.clock,
    )) as Json;
  };
}

describe("fractal-email-send seed", () => {
  it("is seeded", () => {
    expect(def).toBeDefined();
  });

  it("excludes deploy.succeeded from routing while still gating on owner", () => {
    const route = def?.routes.find((r) => r.typePattern === "fractal.*");
    expect(route?.celCondition).toContain(
      'event.type != "fractal.deploy.succeeded"',
    );
    expect(route?.celCondition).toContain("has(event.data.owner)");
  });

  it("has no deploy-succeeded render branch", () => {
    expect(JSON.stringify(def?.definition)).not.toContain("deploy-succeeded");
  });

  it("still handles the actionable failure notifications", () => {
    const src = JSON.stringify(def?.definition);
    expect(src).toContain("build-failed");
    expect(src).toContain("service-crashed");
    expect(src).toContain("resource-warning");
  });

  it("emails custom domain ownership warnings with the domain and deadline", () => {
    const src = JSON.stringify(def?.definition);
    expect(src).toContain("domain.verification_failing");
    expect(src).toContain("domain-verification-failing");
    expect(src).toContain("domain.released");
    expect(src).toContain("domain-released");
    expect(src).toContain("event.data.domain");
    expect(src).toContain("event.data.deadline");
    expect(src).toContain("templateData.domain = domain");
  });

  it("links the service page at the @handle workspace route", async () => {
    const mailroom = new Mailroom();
    mailroom.list.clear();

    await mailroom.send();

    const templateData = mailroom.renders[0]?.templateData as Json;
    expect(templateData.fractalUrl).toBe(`${FRACTAL}/@acme/shop/services/web`);
    // The old /workspaces/<owner>/projects/<project> shape is not a Fractal route
    const src = JSON.stringify(def?.definition);
    expect(src).not.toContain("/workspaces/");
    expect(src).not.toContain("/projects/");
  });

  it("keys each Herald send by event, service, commit, and recipient", async () => {
    const mailroom = new Mailroom();
    mailroom.list.clear();

    await mailroom.send({ recipients: ["owner@acme.test"] });

    expect(mailroom.sent).toEqual([
      {
        to: "owner@acme.test",
        idempotencyKey: "fractal.service.crashed:web:abc123:owner@acme.test",
      },
    ]);
  });
});

describe("fractal-email-send suppression check", () => {
  afterEach(() => {
    // Restore any console spies a test installed
    mock.restore();
  });

  it("reads the lookup URL and key from the worker env, under an input name the worker's step log redacts", () => {
    const inputs = sendStep?.code?.inputs ?? {};
    expect(inputs.vortexApiUrl).toBe("{{ env.VORTEX_API_URL }}");
    expect(inputs.vortexApiKey).toBe("{{ env.VORTEX_API_KEY }}");
    // The worker redacts step inputs by name; a key under another name would be
    // written to the step log in the clear
    const keyInput = Object.entries(inputs).find(
      ([, value]) => value === "{{ env.VORTEX_API_KEY }}",
    )?.[0];
    expect(keyInput).toMatch(/apikey/i);
  });

  it("asks the lookup route, not GraphQL (the list is kept off GraphQL)", () => {
    const source = sendStep?.code?.source ?? "";
    expect(source).toContain(EMAIL_SUPPRESSION_LOOKUP_PATH);
    expect(source).not.toContain("emailSuppressions");
  });

  it("skips a suppressed recipient and sends the rest", async () => {
    const mailroom = new Mailroom();
    const log = spyOn(console, "log").mockImplementation(() => {});

    const result = await mailroom.send();

    expect(result).toEqual({
      sent: 1,
      suppressed: 1,
      unsubscribed: 0,
      invalid: 0,
      suppressionCheck: "checked",
    });
    expect(mailroom.sent.map((s) => s.to)).toEqual(["owner@acme.test"]);
    // One lookup for the whole event, normalized, with the lookup key
    expect(mailroom.lookups).toEqual([
      {
        emails: ["owner@acme.test", "blocked@acme.test"],
        authorization: `Bearer ${LOOKUP_KEY}`,
        at: 0,
      },
    ]);
    // The skip is counted, never logged by address
    const logged = log.mock.calls.flat().join(" ");
    expect(logged).toContain("skipped 1 suppressed recipients");
    expect(logged).not.toContain("blocked@acme.test");
  });

  it("sends to every recipient when none is suppressed", async () => {
    const mailroom = new Mailroom();
    mailroom.list.clear();

    const result = await mailroom.send();

    expect(result).toEqual({
      sent: 2,
      suppressed: 0,
      unsubscribed: 0,
      invalid: 0,
      suppressionCheck: "checked",
    });
    expect(mailroom.sent.map((s) => s.to)).toEqual([
      "owner@acme.test",
      "Blocked@Acme.test ",
    ]);
  });

  it("looks recipients up in batches the lookup accepts", async () => {
    const mailroom = new Mailroom();
    const recipients = Array.from(
      { length: MAX_EMAIL_SUPPRESSION_LOOKUP + 50 },
      (_, i) => `user${i}@acme.test`,
    );
    recipients.push("blocked@acme.test");
    spyOn(console, "log").mockImplementation(() => {});

    const result = await mailroom.send({ recipients });

    expect(mailroom.lookups.map((l) => l.emails.length)).toEqual([
      MAX_EMAIL_SUPPRESSION_LOOKUP,
      51,
    ]);
    expect(result.sent).toBe(MAX_EMAIL_SUPPRESSION_LOOKUP + 50);
    expect(result.suppressed).toBe(1);
  });

  it("retries a lookup that fails for a moment, then checks", async () => {
    const mailroom = new Mailroom();
    mailroom.lookupStatuses = [503];
    mailroom.lookupNetworkErrors = 1;
    spyOn(console, "log").mockImplementation(() => {});

    const result = await mailroom.send();

    expect(mailroom.lookups).toHaveLength(3);
    expect(result.suppressionCheck).toBe("checked");
    expect(mailroom.sent.map((s) => s.to)).toEqual(["owner@acme.test"]);
  });

  it("rides out a rollout whose old pods 404 the route, and still checks", async () => {
    // The new seed runs while vortex-api pods on the old release, which have
    // no lookup route, keep answering 404 for most of the window
    const mailroom = new Mailroom();
    mailroom.downUntil = 20_000;
    mailroom.downStatus = 404;
    spyOn(console, "log").mockImplementation(() => {});

    const result = await mailroom.send();

    expect(mailroom.lookups.length).toBeGreaterThan(2);
    expect(mailroom.now).toBeGreaterThanOrEqual(20_000);
    expect(mailroom.now).toBeLessThan(SUPPRESSION_LOOKUP_WINDOW_MS);
    expect(result).toEqual({
      sent: 1,
      suppressed: 1,
      unsubscribed: 0,
      invalid: 0,
      suppressionCheck: "checked",
    });
    expect(mailroom.sent.map((s) => s.to)).toEqual(["owner@acme.test"]);
  });

  it("sends anyway, relying on Herald, when the lookup stays down for the whole window", async () => {
    for (const downStatus of [404, 500, 503, "network"] as const) {
      const mailroom = new Mailroom();
      mailroom.downUntil = Number.POSITIVE_INFINITY;
      mailroom.downStatus = downStatus;
      const warn = spyOn(console, "warn").mockImplementation(() => {});

      const result = await mailroom.send();

      // Retried for the whole window, then let through
      expect(mailroom.lookups.length).toBeGreaterThan(5);
      expect(mailroom.now).toBeGreaterThanOrEqual(
        SUPPRESSION_LOOKUP_WINDOW_MS - 5_000,
      );
      expect(mailroom.now).toBeLessThanOrEqual(SUPPRESSION_LOOKUP_WINDOW_MS);
      expect(result).toEqual({
        sent: 2,
        suppressed: 0,
        unsubscribed: 0,
        invalid: 0,
        suppressionCheck: "unavailable",
      });
      expect(mailroom.sent.map((s) => s.to)).toEqual([
        "owner@acme.test",
        "Blocked@Acme.test ",
      ]);
      const warned = warn.mock.calls.flat().join(" ");
      expect(warned).toContain("suppression lookup unavailable");
      expect(warned).toContain(
        downStatus === "network" ? "TypeError" : `status ${downStatus}`,
      );
      mock.restore();
    }
  });

  it("does not retry a refused lookup, and sends anyway", async () => {
    for (const status of [400, 401, 403]) {
      const mailroom = new Mailroom();
      mailroom.lookupStatuses = [status];
      const warn = spyOn(console, "warn").mockImplementation(() => {});

      const result = await mailroom.send();

      expect(mailroom.lookups).toHaveLength(1);
      expect(mailroom.now).toBe(0);
      expect(result.suppressionCheck).toBe("unavailable");
      expect(result.sent).toBe(2);
      expect(warn.mock.calls.flat().join(" ")).toContain(`status ${status}`);
      mock.restore();
    }
  });

  it("treats an unreadable answer as unavailable, not as no suppressions", async () => {
    for (const body of [{}, { data: { emailSuppressions: null } }, null]) {
      const mailroom = new Mailroom();
      mailroom.lookupBody = body;
      const warn = spyOn(console, "warn").mockImplementation(() => {});

      const result = await mailroom.send();

      expect(mailroom.lookups).toHaveLength(1);
      expect(result.suppressionCheck).toBe("unavailable");
      expect(warn.mock.calls.flat().join(" ")).toContain(
        "an unreadable answer",
      );
      mock.restore();
    }
  });

  it("keeps what earlier batches found when a later batch fails", async () => {
    const mailroom = new Mailroom();
    mailroom.lookupStatuses = [0, 401];
    spyOn(console, "warn").mockImplementation(() => {});
    spyOn(console, "log").mockImplementation(() => {});
    const recipients = [
      "blocked@acme.test",
      ...Array.from(
        { length: MAX_EMAIL_SUPPRESSION_LOOKUP },
        (_, i) => `user${i}@acme.test`,
      ),
    ];

    const result = await mailroom.send({ recipients });

    expect(mailroom.lookups).toHaveLength(2);
    expect(result.suppressionCheck).toBe("unavailable");
    expect(result.suppressed).toBe(1);
    expect(result.sent).toBe(MAX_EMAIL_SUPPRESSION_LOOKUP);
    expect(mailroom.sent.map((s) => s.to)).not.toContain("blocked@acme.test");
  });

  it("skips recipient addresses it can neither check nor deliver, logged by count", async () => {
    const mailroom = new Mailroom();
    mailroom.list.clear();
    const tooLong = `${"a".repeat(MAX_EMAIL_LENGTH)}@acme.test`;
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    const result = await mailroom.send({
      recipients: ["owner@acme.test", tooLong, "", null, "   "],
    });

    expect(result).toEqual({
      sent: 1,
      suppressed: 0,
      unsubscribed: 0,
      invalid: 4,
      suppressionCheck: "checked",
    });
    // Only the valid address is looked up and sent
    expect(mailroom.lookups.map((l) => l.emails)).toEqual([
      ["owner@acme.test"],
    ]);
    expect(mailroom.sent.map((s) => s.to)).toEqual(["owner@acme.test"]);
    const warned = warn.mock.calls.flat().join(" ");
    expect(warned).toContain("skipped 4 invalid recipient addresses");
    expect(warned).not.toContain("aaaa");
  });

  it("gives the step room for a full lookup window before its sends", () => {
    // The native sandbox's default 30 second timeout would end the step
    // before a full lookup window let any email out
    expect(sendStep?.code?.timeout).toBe(SEND_FRACTAL_EMAIL_TIMEOUT_MS);
    expect(SEND_FRACTAL_EMAIL_TIMEOUT_MS).toBeGreaterThanOrEqual(
      SUPPRESSION_LOOKUP_WINDOW_MS + 30_000,
    );
  });

  it("sends with Herald's suppressions only, and says so, when no lookup key is configured", async () => {
    const mailroom = new Mailroom();
    const warn = spyOn(console, "warn").mockImplementation(() => {});

    const result = await mailroom.send({ vortexApiKey: "" });

    expect(mailroom.lookups).toHaveLength(0);
    expect(result).toEqual({
      sent: 2,
      suppressed: 0,
      unsubscribed: 0,
      invalid: 0,
      suppressionCheck: "disabled",
    });
    expect(warn.mock.calls.flat().join(" ")).toContain(
      "VORTEX_API_KEY not set",
    );
  });

  it("does not look anyone up for an event it does not email", async () => {
    const mailroom = new Mailroom();

    const result = await mailroom.send({
      eventType: "fractal.project.reconciled",
    });

    expect(result).toEqual({ sent: 0, reason: "unknown event type" });
    expect(mailroom.lookups).toHaveLength(0);
  });
});

type FlowStep = {
  id: string;
  type: string;
  next?: string;
  condition?: { expression: string; trueBranch: string; falseBranch: string };
  event?: { operation: string; eventName: string; payload: Json };
};

const flowStep = (id: string) =>
  (def?.definition.steps as FlowStep[] | undefined)?.find((s) => s.id === id);

/**
 * Resolve a whole `{{ steps['id'].output.field }}` template the way the
 * worker does: to the raw value, or "" when the field is absent
 */
const resolveTemplate = (template: unknown, outputs: Record<string, Json>) => {
  const match = String(template).match(
    /^\{\{\s*steps\['([^']+)'\]\.output\.(\w+)\s*\}\}$/,
  );
  if (!match) throw new Error(`not a step output template: ${template}`);
  return outputs[match[1]]?.[match[2]] ?? "";
};

/**
 * Run the send step, then the condition and event steps after it, and return
 * the event the workflow would publish (null when it raises none)
 */
const runToAlert = async (mailroom: Mailroom, input: Json = {}) => {
  const result = await mailroom.send(input);
  const outputs = { "send-emails": result };
  const check = flowStep("check-key-rejected");
  const next = resolveTemplate(check?.condition?.expression, outputs)
    ? check?.condition?.trueBranch
    : check?.condition?.falseBranch;
  if (next !== "alert-key-rejected") return { result, event: null };
  const emit = flowStep("alert-key-rejected")?.event;
  const payload = Object.fromEntries(
    Object.entries(emit?.payload ?? {}).map(([key, value]) => [
      key,
      resolveTemplate(value, outputs),
    ]),
  );
  return { result, event: { type: emit?.eventName, data: payload } };
};

describe("fractal-email-send suppression key alert", () => {
  afterEach(() => {
    mock.restore();
  });

  it("runs after the sends, and only branches to the alert", () => {
    expect(flowStep("send-emails")?.next).toBe("check-key-rejected");
    expect(flowStep("check-key-rejected")?.condition).toMatchObject({
      trueBranch: "alert-key-rejected",
      falseBranch: "end",
    });
    expect(flowStep("alert-key-rejected")).toMatchObject({
      type: "event",
      next: "end",
      event: { operation: "emit", eventName: EMAIL_SUPPRESSION_KEY_REJECTED },
    });
  });

  it("raises the alert when the lookup key is refused (401 or 403)", async () => {
    for (const status of [401, 403]) {
      const mailroom = new Mailroom();
      mailroom.lookupStatuses = [status];
      spyOn(console, "warn").mockImplementation(() => {});

      const { result, event } = await runToAlert(mailroom);

      // Still sent, relying on Herald, and not retried
      expect(result.sent).toBe(2);
      expect(result.suppressionCheck).toBe("unavailable");
      expect(mailroom.lookups).toHaveLength(1);
      expect(result.suppressionRefused).toBe(status);
      expect(event).toEqual({
        type: EMAIL_SUPPRESSION_KEY_REJECTED,
        data: { status },
      });
      mock.restore();
    }
  });

  it("raises it when a later batch is refused", async () => {
    const mailroom = new Mailroom();
    mailroom.lookupStatuses = [0, 403];
    spyOn(console, "warn").mockImplementation(() => {});
    spyOn(console, "log").mockImplementation(() => {});
    const recipients = Array.from(
      { length: MAX_EMAIL_SUPPRESSION_LOOKUP + 1 },
      (_, i) => `user${i}@acme.test`,
    );

    const { event } = await runToAlert(mailroom, { recipients });

    expect(event?.data).toEqual({ status: 403 });
  });

  it("carries no address and no key in the event", async () => {
    const mailroom = new Mailroom();
    mailroom.lookupStatuses = [401];
    spyOn(console, "warn").mockImplementation(() => {});

    const { event } = await runToAlert(mailroom);

    expect(Object.keys(event?.data ?? {})).toEqual(["status"]);
    const raw = JSON.stringify(event);
    expect(raw).not.toContain("@");
    expect(raw).not.toContain(LOOKUP_KEY);
    expect(raw).not.toContain("herald-key");
    expect(raw).not.toContain("render-secret");
    // The emitted payload reads only the step's refused status, never the env
    expect(
      JSON.stringify(flowStep("alert-key-rejected")?.event?.payload),
    ).not.toContain("env.");
  });

  it("raises nothing for an outage, a rollout, another refusal, or an unreadable answer", async () => {
    for (const downStatus of [404, 429, 500, 503, "network"] as const) {
      const mailroom = new Mailroom();
      mailroom.downUntil = Number.POSITIVE_INFINITY;
      mailroom.downStatus = downStatus;
      spyOn(console, "warn").mockImplementation(() => {});

      const { result, event } = await runToAlert(mailroom);

      expect(result.suppressionCheck).toBe("unavailable");
      expect(result).not.toHaveProperty("suppressionRefused");
      expect(event).toBeNull();
      mock.restore();
    }
    for (const setup of [
      (m: Mailroom) => {
        m.lookupStatuses = [400];
      },
      (m: Mailroom) => {
        m.lookupBody = {};
      },
    ]) {
      const mailroom = new Mailroom();
      setup(mailroom);
      spyOn(console, "warn").mockImplementation(() => {});

      const { event } = await runToAlert(mailroom);

      expect(event).toBeNull();
      mock.restore();
    }
  });

  it("raises nothing when the lookup answers or is not configured", async () => {
    spyOn(console, "warn").mockImplementation(() => {});
    spyOn(console, "log").mockImplementation(() => {});
    for (const input of [{}, { vortexApiKey: "" }]) {
      const { event } = await runToAlert(new Mailroom(), input);
      expect(event).toBeNull();
    }
  });
});

/** A fake Gatekeeper for the recipient lookup */
const gatekeeper = (
  members: Array<{ role: string; email?: string }>,
  org: Json = { id: "org-acme", name: "Acme Inc" },
) => {
  const calls: string[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push(url);
    if (url.includes("/api/organization/by-slug/")) return json(org);
    if (url.includes("/api/organization/members")) {
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer sync-token",
      );
      return json({
        data: members.map((m) => ({
          role: m.role,
          user: m.email === undefined ? undefined : { email: m.email },
        })),
      });
    }
    return json({ error: `unexpected ${url}` }, 599);
  };
  const resolve = async () => {
    const fn = new AsyncFunction(
      "input",
      "fetch",
      `"use strict";\n${resolveStep?.code?.source ?? ""}`,
    );
    return (await fn(
      {
        owner: "acme",
        gatekeeperApiUrl: "https://identity.test",
        orgSyncServiceToken: "sync-token",
      },
      fetch,
    )) as { recipients: string[]; workspaceName?: string };
  };
  return { calls, resolve };
};

describe("fractal-email-send recipients", () => {
  afterEach(() => {
    mock.restore();
  });

  it("emails the workspace's owners and admins, never its other members", async () => {
    spyOn(console, "log").mockImplementation(() => {});
    const { resolve } = gatekeeper([
      { role: "owner", email: "Owner@Acme.test" },
      { role: "admin", email: "admin@acme.test" },
      { role: "member", email: "member@acme.test" },
      // a member may hold several comma-separated roles
      { role: "member, Admin", email: "lead@acme.test" },
      // the same person listed twice, in another case
      { role: "admin", email: " owner@acme.test " },
      { role: "owner" },
    ]);

    const result = await resolve();

    expect(result).toEqual({
      recipients: ["owner@acme.test", "admin@acme.test", "lead@acme.test"],
      workspaceName: "Acme Inc",
    });
  });

  it("names the workspace by its handle when it has no name", async () => {
    spyOn(console, "log").mockImplementation(() => {});
    const { resolve } = gatekeeper([{ role: "owner", email: "o@acme.test" }], {
      id: "org-acme",
    });

    expect((await resolve()).workspaceName).toBe("acme");
  });

  it("hands the workspace name on to the send step", () => {
    expect(sendStep?.code?.inputs.workspaceName).toBe(
      "{{ steps['resolve-members'].output.workspaceName }}",
    );
  });
});

describe("fractal-email-send categories", () => {
  afterEach(() => {
    mock.restore();
  });

  it.each([
    ["fractal.service.crashed", "fractal.service-alerts"],
    ["fractal.service.resource_warning", "fractal.service-alerts"],
    ["fractal.build.failed", "fractal.build-failures"],
  ])(
    "sends %s in the %s category, and tells the template",
    async (eventType, category) => {
      const mailroom = new Mailroom();
      mailroom.list.clear();

      await mailroom.send({
        eventType,
        recipients: ["owner@acme.test"],
        workspaceName: "Acme Inc",
      });

      expect(mailroom.heraldBodies.map((b) => b.category)).toEqual([category]);
      expect(mailroom.renders[0]?.templateData).toMatchObject({
        category,
        workspaceName: "Acme Inc",
      });
    },
  );

  it.each(["fractal.domain.verification_failing", "fractal.domain.released"])(
    "sends %s uncategorized, with no unsubscribe",
    async (eventType) => {
      const mailroom = new Mailroom();
      mailroom.list.clear();

      await mailroom.send({
        eventType,
        recipients: ["owner@acme.test"],
        domain: "app.acme.test",
        deadline: "2026-12-06T00:00:00Z",
      });

      expect(mailroom.heraldBodies).toHaveLength(1);
      expect(mailroom.heraldBodies[0]).not.toHaveProperty("category");
      expect(mailroom.renders[0]?.templateData).not.toHaveProperty("category");
    },
  );

  it("covers exactly the alerts people can turn off", () => {
    expect(FRACTAL_EMAIL_CATEGORIES).toEqual({
      "build-failed": "fractal.build-failures",
      "service-crashed": "fractal.service-alerts",
      "resource-warning": "fractal.service-alerts",
    });
  });

  it("counts a recipient Herald skipped for unsubscribing as handled, not failed", async () => {
    const mailroom = new Mailroom();
    mailroom.list.clear();
    mailroom.unsubscribed.add("owner@acme.test");
    const error = spyOn(console, "error").mockImplementation(() => {});
    const log = spyOn(console, "log").mockImplementation(() => {});

    const result = await mailroom.send({
      recipients: ["owner@acme.test", "admin@acme.test"],
    });

    expect(result).toEqual({
      sent: 1,
      suppressed: 0,
      unsubscribed: 1,
      invalid: 0,
      suppressionCheck: "checked",
    });
    expect(mailroom.sent.map((s) => s.to)).toEqual(["admin@acme.test"]);
    expect(error).not.toHaveBeenCalled();
    const logged = log.mock.calls.flat().join(" ");
    expect(logged).toContain(
      "skipped 1 recipients who unsubscribed from fractal.service-alerts",
    );
    expect(logged).not.toContain("owner@acme.test");
  });

  it("still checks the Vortex suppression list before a categorized send", async () => {
    const mailroom = new Mailroom();
    spyOn(console, "log").mockImplementation(() => {});

    const result = await mailroom.send();

    expect(mailroom.lookups).toHaveLength(1);
    expect(result).toMatchObject({ sent: 1, suppressed: 1 });
    expect(mailroom.heraldBodies.map((b) => b.to)).toEqual(["owner@acme.test"]);
  });

  it("never logs a recipient's address when a render or send fails", async () => {
    const mailroom = new Mailroom();
    mailroom.list.clear();
    const error = spyOn(console, "error").mockImplementation(() => {});
    const failing = mailroom.fetch;
    mailroom.fetch = async (url: string, init?: RequestInit) =>
      url === `${HERALD}/messages`
        ? json({ error: "Mail engine unavailable" }, 502)
        : failing(url, init);

    await mailroom.send({ recipients: ["owner@acme.test"] });

    const logged = error.mock.calls.flat().join(" ");
    expect(logged).toContain("herald failed: 502");
    expect(logged).not.toContain("owner@acme.test");
  });
});
