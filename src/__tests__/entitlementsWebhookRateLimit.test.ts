/**
 * The global rate limiter never throttles Aether's signed entitlement
 * deliveries, which all arrive from the worker's single egress IP, while every
 * other route from that IP stays limited
 */

import { afterAll, describe, expect, it, mock } from "bun:test";
import { createHmac } from "node:crypto";

import { Elysia } from "elysia";

const SECRET = "test-billing-webhook-secret";
const WORKER_IP = "203.0.113.7";

const realEnvConfig = await import("lib/config/env.config");
mock.module("lib/config/env.config", () => ({
  ...realEnvConfig,
  BILLING_WEBHOOK_SECRET: SECRET,
}));
// The handler persists each delivery through the server's events client;
// without one it skips that, so the server itself never starts here
mock.module("server", () => ({ eventsClient: null }));

const { default: entitlementsWebhook } = await import(
  "lib/entitlements/webhooks"
);
const { createRateLimit } = await import("rateLimit");

afterAll(() => {
  mock.restore();
});

const MAX = 3;

/** The webhook under its real prefix plus another route, behind the limit */
const createApp = () =>
  new Elysia()
    .use(createRateLimit({ max: MAX }))
    .use(new Elysia({ prefix: "/webhooks" }).use(entitlementsWebhook))
    .post("/graphql", () => ({ data: null }));

const delivery = (signed = true) => {
  const body = JSON.stringify({
    eventType: "entitlement.updated",
    entityType: "organization",
    entityId: "org-1",
    productId: "vortex",
    featureKey: "max_executions_per_month",
    value: -1,
    version: 1,
    timestamp: new Date().toISOString(),
  });
  const signature = createHmac("sha256", signed ? SECRET : "forged")
    .update(body)
    .digest("hex");

  return new Request("http://localhost/webhooks/entitlements", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": WORKER_IP,
      "x-billing-signature": signature,
    },
    body,
  });
};

const graphql = () =>
  new Request("http://localhost/graphql", {
    method: "POST",
    headers: { "cf-connecting-ip": WORKER_IP },
  });

describe("entitlement deliveries and the rate limit", () => {
  it("never throttles a burst of signed deliveries from one address", async () => {
    const app = createApp();

    for (let i = 0; i < MAX * 5; i++) {
      expect((await app.handle(delivery())).status).toBe(200);
    }
  });

  it("still throttles every other route from that address", async () => {
    const app = createApp();

    for (let i = 0; i < MAX; i++) {
      expect((await app.handle(graphql())).status).toBe(200);
    }
    expect((await app.handle(graphql())).status).toBe(429);
  });

  it("does not spend the address's budget for other routes on deliveries", async () => {
    const app = createApp();

    for (let i = 0; i < MAX * 5; i++) await app.handle(delivery());

    expect((await app.handle(graphql())).status).toBe(200);
  });

  it("still rejects an unsigned delivery, limit or not", async () => {
    const app = createApp();

    for (let i = 0; i < MAX * 2; i++) {
      expect((await app.handle(delivery(false))).status).toBe(401);
    }
  });
});
