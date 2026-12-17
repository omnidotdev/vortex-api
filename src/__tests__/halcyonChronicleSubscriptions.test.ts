import { describe, expect, test } from "bun:test";

import {
  HALCYON_AUDIT_EVENT_TYPES,
  HALCYON_CHRONICLE_SUBSCRIPTIONS,
} from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";

/**
 * Halcyon forwards the workspace actions people take to Chronicle but MUST
 * NOT forward its machine events (audit runs, detected findings, monitoring
 * alerts, remediation, opened pull requests, dependency updates and the
 * circuit breaker's self-heal pause), which are high-volume or actorless and
 * would flood the audit log. Every subscription is an exact type, so a new
 * machine event can never match one by accident
 */
describe("Halcyon Chronicle subscriptions", () => {
  const patterns = HALCYON_CHRONICLE_SUBSCRIPTIONS.map((s) => s.typePattern);
  const matches = (type: string) =>
    patterns.some((pattern) => matchGlobPattern(pattern, type));

  test("cover every workspace audit event type", () => {
    const auditTypes = [
      "halcyon.site.created",
      "halcyon.site.updated",
      "halcyon.site.deleted",
      "halcyon.site_monitoring.updated",
      "halcyon.webhook_secret.revealed",
      "halcyon.audit_report.deleted",
      "halcyon.finding_ignore.created",
      "halcyon.finding_ignore.deleted",
      "halcyon.api_key.created",
      "halcyon.api_key.revoked",
      "halcyon.report_share.created",
      "halcyon.report_share.revoked",
      "halcyon.repository.connected",
      "halcyon.repository.disconnected",
      "halcyon.repository.updated",
      "halcyon.github_installation.connected",
      "halcyon.pull_request.requested",
      "halcyon.selfheal.enabled",
      "halcyon.selfheal.disabled",
      "halcyon.selfheal.resumed",
      "halcyon.dependency_settings.updated",
      "halcyon.dependency_selfheal.resumed",
      "halcyon.runa_project.connected",
      "halcyon.runa_project.disconnected",
    ];

    expect<string[]>([...HALCYON_AUDIT_EVENT_TYPES]).toEqual(auditTypes);

    for (const type of auditTypes) expect(matches(type)).toBe(true);
  });

  test("do NOT match Halcyon's machine events", () => {
    const machineTypes = [
      "halcyon.audit.started",
      "halcyon.audit.completed",
      "halcyon.audit.failed",
      "halcyon.finding.detected",
      "halcyon.monitoring.alert",
      "halcyon.selfheal.paused",
      "halcyon.remediation.proposed",
      "halcyon.remediation.verified",
      "halcyon.pull_request.opened",
      "halcyon.pull_request.merged",
      "halcyon.selfheal.reverted",
      "halcyon.site.crawled",
      "halcyon.repository.synced",
      "halcyon.api_key.used",
      "halcyon.dependency_update.opened",
      "halcyon.dependency_update.merged",
    ];

    for (const type of machineTypes) expect(matches(type)).toBe(false);
  });

  test("are exact types, never patterns", () => {
    for (const pattern of patterns) {
      expect(pattern).not.toContain("*");
      expect(pattern).toMatch(/^halcyon\.[a-z_]+\.[a-z_]+$/);
    }
  });

  test("have stable, unique subscription names (idempotent re-seed keys)", () => {
    const names = HALCYON_CHRONICLE_SUBSCRIPTIONS.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names)
      expect(name).toMatch(/^chronicle-audit-log-halcyon-/);
  });
});
