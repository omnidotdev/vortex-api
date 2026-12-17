import { describe, expect, test } from "bun:test";

import { HALCYON_CHRONICLE_SUBSCRIPTIONS } from "lib/db/seeds/eventSubscriptions.seed";
import { matchGlobPattern } from "lib/graphql/plugins/publishEvent.plugin";

/**
 * Halcyon forwards the workspace actions people take to Chronicle but MUST
 * NOT forward its machine events (audit runs, detected findings, monitoring
 * alerts, remediation, pull requests, dependency updates and the circuit
 * breaker's self-heal pause), which are high-volume or actorless and would
 * flood the audit log. `matchGlobPattern` treats `*` as `.*`, so a blanket
 * `halcyon.*` cannot exclude them: one pattern per audited entity, and exact
 * types for `selfheal`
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
      "halcyon.finding_ignore.created",
      "halcyon.finding_ignore.deleted",
      "halcyon.api_key.created",
      "halcyon.api_key.revoked",
      "halcyon.report_share.created",
      "halcyon.report_share.revoked",
      "halcyon.repository.connected",
      "halcyon.repository.disconnected",
      "halcyon.repository.updated",
      "halcyon.selfheal.enabled",
      "halcyon.selfheal.disabled",
      "halcyon.selfheal.resumed",
      "halcyon.dependency_settings.updated",
      "halcyon.dependency_selfheal.resumed",
      "halcyon.runa_project.connected",
      "halcyon.runa_project.disconnected",
    ];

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
      "halcyon.dependency_update.opened",
      "halcyon.dependency_update.merged",
    ];

    for (const type of machineTypes) expect(matches(type)).toBe(false);
  });

  test("have stable, unique subscription names (idempotent re-seed keys)", () => {
    const names = HALCYON_CHRONICLE_SUBSCRIPTIONS.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names)
      expect(name).toMatch(/^chronicle-audit-log-halcyon-/);
  });
});
