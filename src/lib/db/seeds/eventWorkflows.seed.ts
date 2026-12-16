import { and, eq, inArray } from "drizzle-orm";

import { PLATFORM_ORG_ID } from "lib/config/env.config";
import { eventRoutingRuleTable, workflowTable } from "lib/db/schema";
import { withHtmlRenderer } from "lib/email/htmlRenderer";
import {
  EMAIL_SUPPRESSION_LOOKUP_PATH,
  MAX_EMAIL_LENGTH,
  MAX_EMAIL_SUPPRESSION_LOOKUP,
} from "lib/email/suppression";
import crystalBountyFunded from "./crystalBountyFunded.workflow.json";
import crystalDigitalPurchase from "./crystalDigitalPurchase.workflow.json";
import crystalDonationReceived from "./crystalDonationReceived.workflow.json";
import crystalSponsorshipCancelled from "./crystalSponsorshipCancelled.workflow.json";
import crystalSponsorshipCreated from "./crystalSponsorshipCreated.workflow.json";
import crystalSponsorshipPaymentFailed from "./crystalSponsorshipPaymentFailed.workflow.json";
import crystalSponsorshipRenewed from "./crystalSponsorshipRenewed.workflow.json";
import haloFulfillmentSubmissionFailed from "./haloFulfillmentSubmissionFailed.workflow.json";
import haloOrderConfirmed from "./haloOrderConfirmed.workflow.json";
import haloOrderShipped from "./haloOrderShipped.workflow.json";
import haloSubscriptionCanceled from "./haloSubscriptionCanceled.workflow.json";
import haloSubscriptionPaymentFailed from "./haloSubscriptionPaymentFailed.workflow.json";

/**
 * Fractal operator alerts for Omni staff: a project deletion held on final
 * backups that have not completed, a failed backup, a backup policy that has
 * missed two scheduled backups since its last successful one (its schedule
 * stopped without any backup failing), and a node pool running low on room
 * for databases, volumes, and game servers. They route only to
 * fractal-staff-alert-send, which emails the platform workspace's owners and
 * admins, and the customer route (fractal-email-send) excludes them by type,
 * so a workspace never receives one
 */
export const FRACTAL_STAFF_ALERT_TYPES = [
  "fractal.project.deletion_held",
  "fractal.backup.failed",
  "fractal.backup.stale",
  "fractal.capacity.low",
] as const;

/**
 * Most backup failures, and separately most stalled backup policies, emailed
 * to each staff recipient a UTC day. A broad outage then sends a few alerts,
 * not one per service, on the Herald tenant the customer notifications share;
 * the last one says where the rest are
 */
export const BACKUP_FAILURE_ALERTS_A_DAY = 5;

/**
 * Emitted by fractal-email-send when vortex-api refuses its suppression lookup
 * (401 or 403): the worker's VORTEX_API_KEY no longer matches vortex-api's
 * EMAIL_SUPPRESSION_LOOKUP_KEY, so notifications go out checked against
 * Herald's suppressions only. fractal-staff-alert-send emails staff about it at
 * most once a UTC day. Its payload is the refused status alone: no address,
 * no key
 */
export const EMAIL_SUPPRESSION_KEY_REJECTED =
  "vortex.email_suppression.key_rejected";

/**
 * The source the worker stamps on every event a workflow's event step emits.
 * The event step publishes straight to the event bus, so the alert still goes
 * out while the lookup key is wrong
 */
export const WORKFLOW_EVENT_SOURCE = "vortex.workflow";

/**
 * The key mismatch alert, written here rather than rendered by fractal-app: it
 * goes to staff only, carries no event data, and names the settings to check
 */
const KEY_REJECTED_EMAIL = {
  subject: "Fractal notifications are skipping the Vortex suppression check",
  html: [
    "<p>Vortex refused the email suppression lookup that runs before every Fractal notification, so notifications are going out without checking the Vortex suppression list.</p>",
    "<p>Recipients are still protected by Herald's own suppressions: Herald refuses every bounced, complained, or unsubscribed address on each send.</p>",
    "<p>A refused lookup means the two sides of one key no longer match. Check that these read the same value:</p>",
    "<ul>",
    "<li><code>VORTEX_API_KEY</code> on the <code>vortex-worker</code> deployment</li>",
    "<li><code>EMAIL_SUPPRESSION_LOOKUP_KEY</code> on the <code>vortex-api</code> deployment</li>",
    "<li>both come from the <code>lookup-key</code> entry of the Secret <code>vortex-email-suppression</code> in the <code>fractal-vortex</code> namespace, so a pod started before the Secret last changed holds a stale copy until it restarts</li>",
    "</ul>",
    "<p>You get at most one of these a day while the lookup keeps being refused.</p>",
    '<p>Questions: <a href="mailto:support@omni.dev">support@omni.dev</a></p>',
  ].join(""),
};

/**
 * Billing reconciler alerts for Omni staff: a product's daily orphan
 * subscription reconciler found a subscription that can still charge but whose
 * customer no longer maps to a live account or workspace (or maps to nothing).
 * Each product raises it under its own source; billing-staff-alert-send emails
 * the platform workspace's owners and admins, never a customer
 */
export const BILLING_STAFF_ALERTS = [
  { type: "aether.billing.orphan_subscriptions_found", source: "omni.aether" },
  {
    type: "crystal.billing.orphan_subscriptions_found",
    source: "omni.crystal",
  },
  { type: "halo.billing.orphan_subscriptions_found", source: "omni.halo" },
] as const;

/**
 * Metering alerts for Omni staff: a billed period has whole hours in which a
 * workspace's usage was never recorded (a metering or usage intake outage),
 * so the usage in them went unbilled. billing-staff-alert-send emails the
 * platform workspace's owners and admins, never a customer
 */
export const BILLING_METERING_ALERTS = [
  { type: "aether.billing.metering_gap_detected", source: "omni.aether" },
] as const;

/**
 * Courtesy credit alerts for Omni staff: a listed subscription reached one of
 * its courtesy credit invoices, credited or not, so a person checks each one
 * while the invoice is still a draft. billing-staff-alert-send emails the
 * platform workspace's owners and admins, never a customer
 */
export const BILLING_COURTESY_ALERTS = [
  { type: "aether.billing.courtesy_credit_checked", source: "omni.aether" },
] as const;

/** Most gaps listed in one metering alert email */
export const METERING_GAP_MAX_ROWS = 20;

/** Most subscriptions listed in one billing alert email */
export const BILLING_ALERT_MAX_ROWS = 50;

/**
 * Render a billing staff alert and send it to each staff recipient through
 * Herald. The events carry processor and account ids, amounts, statuses, and
 * hours only (no customer emails or names), so the emails do too.
 *
 * - A reconciler alert has one idempotency key per recipient, product, mode,
 *   and UTC day: a reconciler that runs on several replicas, or restarts and
 *   runs again that day, sends one email a day
 * - A metering gap alert has one key per recipient and billed period, so a
 *   redelivered invoice never sends it twice
 * - A courtesy credit alert has one key per recipient, invoice, and outcome,
 *   so a redelivered invoice never sends it twice
 *
 * A 429 or 5xx from Herald fails the step so the run is retried; an address
 * Herald refuses (4xx) is not retried
 */
const SEND_BILLING_ALERT_SOURCE = [
  "const { event, recipients, heraldUrl, heraldKey } = input;",
  "if (!recipients || recipients.length === 0) throw new Error('[billing-staff-alert] no staff recipients');",
  "if (!heraldUrl || !heraldKey) throw new Error('[billing-staff-alert] email is not configured');",
  `const MAX_ROWS = ${BILLING_ALERT_MAX_ROWS};`,
  `const MAX_GAP_ROWS = ${METERING_GAP_MAX_ROWS};`,
  "const data = (event && event.data) || {};",
  "const product = String(event.type || '').split('.')[0] || 'unknown';",
  "const esc = (value) => String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;');",
  "const count = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);",
  "const from = 'Omni Billing <billing@send.omni.dev>';",
  "const cell = (value) => '<td style=\"padding:4px 8px;border-bottom:1px solid #ddd\">' + esc(value) + '</td>';",
  "const tableOf = (head, rows) => rows.length === 0 ? '' : [",
  "  '<table style=\"border-collapse:collapse;font-size:13px\"><thead><tr>',",
  "  head.map((h) => '<th style=\"text-align:left;padding:4px 8px;border-bottom:2px solid #999\">' + h + '</th>').join(''),",
  "  '</tr></thead><tbody>',",
  "  rows.map((r) => '<tr>' + r.map(cell).join('') + '</tr>').join(''),",
  "  '</tbody></table>',",
  "].join('');",
  "const sendAll = async (subject, html, keyParts) => {",
  "  let sent = 0;",
  "  let retryable = 0;",
  "  for (const recipient of recipients) {",
  "    const res = await fetch(heraldUrl + '/messages', {",
  "      method: 'POST',",
  "      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + heraldKey },",
  "      body: JSON.stringify({ to: recipient.email, from, subject, html, idempotencyKey: [event.type, ...keyParts, recipient.email].join(':') })",
  "    });",
  "    if (res.ok) {",
  "      sent++;",
  "      continue;",
  "    }",
  "    const refusal = await res.json().catch(() => ({}));",
  "    console.error('[billing-staff-alert] herald refused a send: ' + res.status + ' ' + (refusal.code || ''));",
  "    if (res.status === 429 || res.status >= 500) retryable++;",
  "  }",
  "  if (retryable > 0) throw new Error('[billing-staff-alert] ' + retryable + ' sends failed, retrying');",
  "  return { sent };",
  "};",
  "if (String(event.type || '').endsWith('.billing.courtesy_credit_checked')) {",
  "  const usd = (value) => (value == null || !Number.isFinite(Number(value)) ? 'unknown' : (Number(value) < 0 ? '-$' : '$') + (Math.abs(Number(value)) / 100).toFixed(2));",
  "  const ordinal = count(data.ordinal);",
  "  const of = count(data.of) || 3;",
  "  const workspace = String(data.workspace || 'unknown');",
  "  const applied = data.applied === true;",
  "  const reasons = {",
  "    'no-usage-in-period': 'the billed period had no usage left to bill',",
  "    'no-overage': 'the period had no overage',",
  "    'covered-by-account-credit': \"the account's credit balance covered the whole overage\",",
  "    'no-compute-overage': 'the overage had no compute part',",
  "    'none-planned': 'no credit was planned when the overage line was added',",
  "  };",
  "  const reason = reasons[data.reason] || String(data.reason || 'unknown');",
  "  const invoiceId = String(data.invoiceId || '');",
  "  const subject = '[' + product + '] Courtesy credit ' + ordinal + ' of ' + of + (applied ? ' applied: ' + usd(data.creditCents) + ' off ' + workspace + \"'s invoice\" : ' NOT applied for ' + workspace + ': ' + reason);",
  "  const rows = [",
  "    ['Workspace', workspace],",
  "    ['Invoice', invoiceId + (data.invoiceNumber ? ' (' + data.invoiceNumber + ')' : ' (number assigned when it finalizes)')],",
  "    ['Courtesy invoice', ordinal + ' of ' + of],",
  "    ['Billed period', (data.periodStart || 'unknown') + ' to ' + (data.periodEnd || 'unknown')],",
  "    ['Compute overage', usd(data.computeOverageCents)],",
  "    ['Overage line', data.overageLineCents == null ? 'none' : usd(data.overageLineCents)],",
  "    ['Courtesy credit', applied ? '-' + usd(data.creditCents) + ' (listed amount ' + usd(data.amountCents) + ')' : 'none (listed amount ' + usd(data.amountCents) + ')'],",
  "    ['Invoice total after the credit', usd(data.invoiceTotalCents)],",
  "    ['Subscription', data.subscriptionId],",
  "    ['Billing account', data.billingAccountId],",
  "  ];",
  "  const html = [",
  "    applied",
  "      ? '<p>A courtesy credit was added to a draft invoice. Check it in Stripe before the invoice finalizes (about an hour after it was created): the line should read \"Courtesy credit (' + ordinal + ' of ' + of + ')\" for -' + esc(usd(data.creditCents)) + ', and the total should match below.</p>'",
  "      : '<p>A courtesy invoice got no credit because ' + esc(reason) + '. It still counts as ' + ordinal + ' of ' + of + '. If the customer should get the credit on it anyway, add it to the draft by hand before it finalizes (about an hour after it was created).</p>',",
  "    tableOf(['Field', 'Value'], rows),",
  "    invoiceId ? '<p><a href=\"https://dashboard.stripe.com/invoices/' + encodeURIComponent(invoiceId) + '\">Open the invoice in Stripe</a></p>' : '',",
  "  ].join('');",
  "  return sendAll(subject, html, [invoiceId, applied ? 'applied' : 'not_applied']);",
  "}",
  "if (String(event.type || '').endsWith('.billing.metering_gap_detected')) {",
  "  const missing = count(data.missingHours);",
  "  const app = String(data.appId || 'unknown');",
  "  const gaps = (Array.isArray(data.gaps) ? data.gaps : []).filter((g) => g && typeof g === 'object').slice(0, MAX_GAP_ROWS);",
  "  const unlisted = count(data.unlistedGaps) + Math.max(0, (Array.isArray(data.gaps) ? data.gaps.length : 0) - gaps.length);",
  "  const subject = '[' + product + '] ' + missing + ' unmetered hour(s) in a billed ' + app + ' period';",
  "  const html = [",
  "    '<p>A billed ' + esc(app) + ' period has whole hours with no usage recorded between hours that have some. The operator or the usage intake recorded nothing in them, so the usage in them was not billed. The invoice billed the usage that was recorded.</p>',",
  "    '<p>Billing account: ' + esc(data.billingAccountId) + ' &middot; ' + esc(data.entityType) + ' ' + esc(data.entityId) + '</p>',",
  "    '<p>Period: ' + esc(data.periodStart) + ' to ' + esc(data.periodEnd) + ' &middot; invoice: ' + esc(data.invoiceId || 'none') + ' &middot; subscription: ' + esc(data.subscriptionId || 'none') + '</p>',",
  "    '<p>Unmetered hours: ' + missing + '</p>',",
  "    tableOf(['From', 'Until', 'Hours'], gaps.map((g) => [g.from, g.until, g.hours])),",
  "    unlisted > 0 ? '<p>' + unlisted + ' more gap(s) are not listed; the service logs have them.</p>' : '',",
  "    '<p>Check the metering logs for these hours. If many workspaces show the same hours, metering itself was down; if only this one does, look at what failed for it.</p>',",
  "  ].join('');",
  "  return sendAll(subject, html, [String(data.billingAccountId || ''), String(data.invoiceId || data.periodEnd || '')]);",
  "}",
  "const mode = data.mode === 'enforce' ? 'enforce' : 'dry-run';",
  "const at = Date.parse(data.checkedAt || event.timestamp) || Date.now();",
  "const utcDay = new Date(at).toISOString().slice(0, 10);",
  "const orphans = count(data.orphans);",
  "const unmapped = count(data.unmapped);",
  "const canceled = count(data.canceled);",
  "const errors = count(data.errors);",
  "const money = (amount, currency) => {",
  "  if (amount == null || amount === '') return '';",
  "  const n = Number(amount);",
  "  if (!Number.isFinite(n)) return '';",
  "  const code = String(currency || '').toUpperCase();",
  "  // Zero-decimal currencies are already whole units",
  "  const zeroDecimal = ['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'].includes(code);",
  "  return (zeroDecimal ? String(n) : (n / 100).toFixed(2)) + ' ' + code;",
  "};",
  "const rows = (Array.isArray(data.subscriptions) ? data.subscriptions : []).filter((r) => r && typeof r === 'object').slice(0, MAX_ROWS);",
  "const flagged = orphans + unmapped;",
  "const breaker = data.breakerTripped === true;",
  "const subject = '[' + product + '] ' + (flagged > 0 ? flagged + ' subscription(s) still charging with no live owner' : 'orphan subscription check skipped ' + errors + ' subscription(s) on lookup errors') + (mode === 'enforce' ? '' : ' (dry run)');",
  "const head = ['Subscription', 'Customer', 'Connected account', 'Status', 'Amount', 'Interval', 'Classification', 'Reason', 'Action'];",
  "const table = tableOf(head, rows.map((r) => [r.subscriptionId, r.customerId, r.connectedAccountId || '', r.status, money(r.amount, r.currency), r.interval, r.classification, r.reason, r.action]));",
  "const more = flagged > rows.length ? '<p>Only the first ' + rows.length + ' are listed; the reconciler logs the rest.</p>' : '';",
  "const action = breaker",
  "  ? '<p>The reconciler is in enforce mode but found more orphans than it will cancel in one run, so it canceled nothing. This usually means the service is reading the wrong database (a staging copy or an old backup) against the live processor account. Check before canceling anything.</p>'",
  "  : mode === 'enforce'",
  "  ? '<p>The reconciler is in enforce mode: it canceled every orphaned subscription it could (no proration, no final invoice). Unmapped subscriptions are never canceled automatically.</p>'",
  "  : '<p>The reconciler is in dry-run mode, so nothing was canceled. Review each subscription in the processor dashboard; set <code>ORPHAN_SUBSCRIPTION_RECONCILE=enforce</code> on the service to let the reconciler cancel orphans itself.</p>';",
  "const lead = flagged > 0",
  "  ? 'The ' + esc(product) + ' orphan subscription reconciler found subscriptions that can still charge a customer who no longer has a live account or workspace.'",
  "  : 'The ' + esc(product) + ' orphan subscription reconciler could not check every subscription: some lookups failed, so it skipped them.';",
  "const html = [",
  "  '<p>' + lead + '</p>',",
  "  '<p>Checked: ' + count(data.checked) + ' &middot; orphaned: ' + orphans + ' &middot; unmapped: ' + unmapped + ' &middot; canceled: ' + canceled + ' &middot; lookup errors: ' + errors + '</p>',",
  "  action,",
  "  errors > 0 ? '<p>Some lookups failed, so the reconciler skipped those subscriptions rather than act on them. Check the service logs.</p>' : '',",
  "  table,",
  "  more,",
  "  '<p>Orphaned: the customer maps to an account or workspace that was deleted. Unmapped: the customer maps to nothing the product knows, so it needs a human look.</p>',",
  "].join('');",
  "return sendAll(subject, html, [mode, utcDay]);",
].join("\n");

/**
 * Resolve who a Fractal staff alert goes to: the owners and admins of the
 * platform workspace, read from Gatekeeper with the same org-sync lookup the
 * customer notifications use, each marked with whether they are a member of
 * the alert's workspace (only a member can open its dashboard page, so only a
 * member gets the link). Throws (failing the run, which is retried) when the
 * roster cannot be read or names no one, so an alert is never dropped
 * silently. A workspace Gatekeeper does not know just makes no one a member
 */
const RESOLVE_STAFF_SOURCE = [
  "const { staffOrgId, workspace, gatekeeperApiUrl, orgSyncServiceToken, label } = input;",
  "// The calling workflow's log tag, so a failed lookup names the right alert",
  "const tag = '[' + (label || 'fractal-staff-alert') + '] ';",
  "if (!staffOrgId || !gatekeeperApiUrl || !orgSyncServiceToken) {",
  "  throw new Error(tag + 'staff lookup is not configured');",
  "}",
  "const membersOf = async (orgId) => {",
  "  const res = await fetch(gatekeeperApiUrl + '/api/organization/members?orgId=' + encodeURIComponent(orgId), {",
  "    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + orgSyncServiceToken }",
  "  });",
  "  if (!res.ok) throw new Error(tag + 'member lookup failed: ' + res.status);",
  "  const body = await res.json();",
  "  return Array.isArray(body && body.data) ? body.data : [];",
  "};",
  "const userIdOf = (m) => m.userId || (m.user && m.user.id) || '';",
  "// A member may hold several comma-separated roles",
  "const isStaff = (m) => String(m.role || '').split(',').some((r) => ['owner', 'admin'].includes(r.trim().toLowerCase()));",
  "const staff = new Map();",
  "for (const m of (await membersOf(staffOrgId)).filter(isStaff)) {",
  "  const email = String((m.user && m.user.email) || '').trim().toLowerCase();",
  "  if (email && !staff.has(email)) staff.set(email, userIdOf(m));",
  "}",
  "if (staff.size === 0) throw new Error(tag + 'the platform workspace has no owner or admin with an email');",
  "let memberIds = new Set();",
  "const handle = String(workspace || '').trim().toLowerCase();",
  "if (handle) {",
  "  const orgRes = await fetch(gatekeeperApiUrl + '/api/organization/by-slug/' + encodeURIComponent(handle), {",
  "    headers: { 'Content-Type': 'application/json' }",
  "  });",
  "  if (orgRes.ok) {",
  "    const org = await orgRes.json();",
  "    if (org && org.id) memberIds = new Set((await membersOf(org.id)).map(userIdOf).filter(Boolean));",
  "  } else if (orgRes.status !== 404) {",
  "    throw new Error(tag + 'workspace lookup failed: ' + orgRes.status);",
  "  }",
  "}",
  "const recipients = [...staff].map(([email, userId]) => ({ email, member: Boolean(userId) && memberIds.has(userId) }));",
  "console.log(tag + 'resolved ' + recipients.length + ' staff recipients, ' + recipients.filter((r) => r.member).length + ' in the workspace');",
  "return { recipients };",
].join("\n");

/**
 * Render a Fractal staff alert and send it to each staff recipient through
 * Herald, which writes the plain-text part from the html (every link kept as
 * `label (url)`) and refuses a suppressed address.
 *
 * Every email names the alert's workspace, project, namespace, and resource;
 * only a member of the workspace also gets the dashboard link. An alert that
 * names no workspace (its project could not be found) is still sent, naming
 * its namespace only. The suppression key alert (EMAIL_SUPPRESSION_KEY_REJECTED)
 * is a fixed email, KEY_REJECTED_EMAIL, with no fractal-app render.
 *
 * The Herald idempotency keys throttle as well as deduplicate:
 * - A held deletion has one key per recipient a hold day (counted from when
 *   the hold started), so a retried run or an operator restart re-raising the
 *   hold sends nothing new.
 * - A failed backup takes one of BACKUP_FAILURE_ALERTS_A_DAY slot keys per
 *   recipient a UTC day, the first one free. Herald's idempotent insert makes
 *   taking a slot atomic, and the subject of the message a slot holds (which
 *   names exactly one service and namespace) tells whether it is this
 *   failure's, so a retry, or the same service failing again that day, takes
 *   no second slot. With every slot held by other failures nothing is sent;
 *   the last slot's email says so.
 * - A stalled backup policy takes a slot the same way, from its own
 *   BACKUP_FAILURE_ALERTS_A_DAY a day (the keys name the event type), so a
 *   policy that stays stalled is emailed once a UTC day and a day of failures
 *   never crowds it out.
 * - A pool low on capacity has one key per recipient, pool, level, and UTC
 *   day, so staff hear once a day about each pool while it stays low or full,
 *   and at once when it goes from low to full. It names no workspace, so it
 *   carries no dashboard link.
 * - The suppression key alert has one key per recipient a UTC day, so staff
 *   hear about a refused lookup once a day however many notifications hit it.
 *
 * A 429 or 5xx from Herald fails the step so the run is retried; an address
 * Herald refuses (4xx) is not retried
 */
const SEND_STAFF_ALERT_SOURCE = [
  "const { event, recipients, fractalAppUrl, emailRenderSecret, heraldUrl, heraldKey } = input;",
  "if (!recipients || recipients.length === 0) throw new Error('[fractal-staff-alert] no staff recipients');",
  "if (!fractalAppUrl || !emailRenderSecret || !heraldUrl || !heraldKey) {",
  "  throw new Error('[fractal-staff-alert] email is not configured');",
  "}",
  `const SLOTS = ${BACKUP_FAILURE_ALERTS_A_DAY};`,
  "const data = (event && event.data) || {};",
  "// Dashboard links are lowercase (Omni URL grammar: /@<workspace>/<project>)",
  "const segment = (value) => encodeURIComponent(String(value || '').trim().toLowerCase());",
  "const projectUrl = data.workspace && data.project ? fractalAppUrl + '/@' + segment(data.workspace) + '/' + segment(data.project) : '';",
  "const at = Date.parse(event.timestamp) || Date.now();",
  "const utcDay = new Date(at).toISOString().slice(0, 10);",
  "let templateId;",
  "let templateData;",
  "let link;",
  "let heldKey;",
  "let fixedEmail;",
  `if (event.type === '${EMAIL_SUPPRESSION_KEY_REJECTED}') {`,
  "  // One key per recipient a UTC day, however many notifications hit the refused lookup",
  `  fixedEmail = ${JSON.stringify(KEY_REJECTED_EMAIL)};`,
  "  heldKey = [event.type, utcDay].join(':');",
  "} else if (event.type === 'fractal.project.deletion_held') {",
  "  templateId = 'project-deletion-held';",
  "  templateData = { projectName: data.displayName || data.project, workspace: data.workspace, message: data.message, heldSince: data.heldSince, namespace: data.namespace, resourceName: data.resourceId };",
  "  link = projectUrl;",
  "  const since = Date.parse(data.heldSince);",
  "  const holdDay = Number.isFinite(since) ? 'day-' + Math.max(0, Math.floor((at - since) / 86400000)) : utcDay;",
  "  heldKey = [event.type, data.resourceId || data.project, data.deletionRequest || 'none', holdDay].join(':');",
  "} else if (event.type === 'fractal.backup.failed') {",
  "  templateId = 'backup-failed';",
  "  templateData = { serviceName: data.service, projectName: data.displayName || data.project, workspace: data.workspace, trigger: data.trigger, source: data.source, namespace: data.namespace, resourceName: data.resourceId, reason: data.message };",
  "  link = projectUrl && data.service ? projectUrl + '/services/' + segment(data.service) : projectUrl;",
  "} else if (event.type === 'fractal.backup.stale') {",
  "  templateId = 'backup-stale';",
  "  templateData = { serviceName: data.service, projectName: data.displayName || data.project, workspace: data.workspace, source: data.source, namespace: data.namespace, resourceName: data.policy, lastSuccess: data.lastSuccess, schedule: data.schedule };",
  "  link = projectUrl && data.service ? projectUrl + '/services/' + segment(data.service) : projectUrl;",
  "} else if (event.type === 'fractal.capacity.low') {",
  "  templateId = 'capacity-low';",
  "  templateData = { pool: data.pool, level: data.level, reasons: data.reasons || [], nodes: data.nodes, volumeLimit: data.volumeLimit, volumesUsed: data.volumesUsed, freeSlots: data.freeSlots, placeableSmall: data.placeableSmall, memoryRequestedPercent: data.memoryRequestedPercent, memoryUsedPercent: data.memoryUsedPercent, asleepGameServers: data.asleepGameServers, wakeReserve: data.wakeReserve, pendingVolumePods: data.pendingVolumePods, acceptingNewVolumes: data.acceptingNewVolumes, acceptingNewDatabases: data.acceptingNewDatabases, measuredAt: data.measuredAt };",
  "  // One email per pool and level a UTC day: going from low to full is news, a pool staying full is not",
  "  heldKey = [event.type, data.pool || 'cluster', data.level || 'low', utcDay].join(':');",
  "} else {",
  "  return { sent: 0, reason: 'not a staff alert' };",
  "}",
  "const rendered = new Map();",
  "const render = async (member, lastToday) => {",
  "  if (fixedEmail) return fixedEmail;",
  "  const variant = (member ? 'member' : 'other') + (lastToday ? ':last' : '');",
  "  if (!rendered.has(variant)) {",
  "    const res = await fetch(fractalAppUrl + '/api/email/render', {",
  "      method: 'POST',",
  "      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + emailRenderSecret },",
  "      body: JSON.stringify({ templateId, templateData: { ...templateData, fractalUrl: member ? link : '', lastToday } })",
  "    });",
  "    if (!res.ok) throw new Error('[fractal-staff-alert] render failed: ' + res.status);",
  "    rendered.set(variant, await res.json());",
  "  }",
  "  return rendered.get(variant);",
  "};",
  "// Fractal's branded sender on the DKIM-verified send.omni.dev domain",
  "const from = 'Fractal <fractal@send.omni.dev>';",
  "const send = (to, email, idempotencyKey) => fetch(heraldUrl + '/messages', {",
  "  method: 'POST',",
  "  headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + heraldKey },",
  "  body: JSON.stringify({ to, from, subject: email.subject, html: email.html, idempotencyKey })",
  "});",
  "let sent = 0;",
  "let capped = 0;",
  "let retryable = 0;",
  "const refused = async (res) => {",
  "  const refusal = await res.json().catch(() => ({}));",
  "  console.error('[fractal-staff-alert] herald refused a send: ' + res.status + ' ' + (refusal.code || ''));",
  "  if (res.status === 429 || res.status >= 500) retryable++;",
  "};",
  "for (const recipient of recipients) {",
  "  const member = Boolean(link) && recipient.member === true;",
  "  if (heldKey) {",
  "    const res = await send(recipient.email, await render(member, false), heldKey + ':' + recipient.email);",
  "    if (res.ok) sent++;",
  "    else await refused(res);",
  "    continue;",
  "  }",
  "  let placed = false;",
  "  for (let slot = 1; slot <= SLOTS && !placed; slot++) {",
  "    const email = await render(member, slot === SLOTS);",
  "    // Failed and stalled backups each have their own slots",
  "    const res = await send(recipient.email, email, [event.type, utcDay, slot, recipient.email].join(':'));",
  "    if (!res.ok) {",
  "      await refused(res);",
  "      placed = true;",
  "      break;",
  "    }",
  "    const { id } = await res.json();",
  "    const heldRes = await fetch(heraldUrl + '/messages/' + encodeURIComponent(id), { headers: { 'Authorization': 'Bearer ' + heraldKey } });",
  "    if (!heldRes.ok) throw new Error('[fractal-staff-alert] could not read an alert slot: ' + heldRes.status);",
  "    const holder = await heldRes.json();",
  "    if (String(holder.subject || '').trim() === String(email.subject || '').trim()) {",
  "      sent++;",
  "      placed = true;",
  "    }",
  "  }",
  "  if (!placed) capped++;",
  "}",
  "if (capped > 0) console.log('[fractal-staff-alert] ' + capped + ' recipients are past the daily ' + event.type + ' alerts');",
  "if (retryable > 0) throw new Error('[fractal-staff-alert] ' + retryable + ' sends failed, retrying');",
  "return { sent, capped };",
].join("\n");

/**
 * How long the Fractal send step keeps retrying a suppression lookup that
 * could not complete (network error, timeout, 404 from a vortex-api pod still
 * on the old release, 429, 5xx) before sending without it. Long enough to ride
 * out a restart or rollout; the worker never retries a failed run (its Hatchet
 * task has no retries and `settings.retryPolicy` is not applied)
 */
export const SUPPRESSION_LOOKUP_WINDOW_MS = 30_000;

/** Longest single lookup attempt, and the longest wait between attempts */
const SUPPRESSION_LOOKUP_ATTEMPT_MS = 5_000;

/**
 * The send step's own timeout. The native sandbox defaults to 30 seconds,
 * which a full lookup window alone would use up before any email is sent
 */
export const SEND_FRACTAL_EMAIL_TIMEOUT_MS = 90_000;

/**
 * Resolve who a Fractal notification goes to: the owners and admins of the
 * event's workspace, read from Gatekeeper with the org-sync service token
 * (a member may hold several comma-separated roles). Addresses are trimmed,
 * lowercased, and deduplicated. Also returns the workspace's name for the
 * email's footer, which says why the reader gets it. A workspace or member
 * list that cannot be read resolves to no recipients (logged)
 */
const RESOLVE_WORKSPACE_ADMINS_SOURCE = [
  "const { owner, gatekeeperApiUrl, orgSyncServiceToken } = input;",
  "const orgRes = await fetch(gatekeeperApiUrl + '/api/organization/by-slug/' + encodeURIComponent(String(owner)), {",
  "  headers: { 'Content-Type': 'application/json' }",
  "});",
  "if (!orgRes.ok) {",
  "  console.error('[fractal-email] org lookup failed for ' + owner + ': ' + orgRes.status);",
  "  return { recipients: [] };",
  "}",
  "const org = await orgRes.json();",
  "const membersRes = await fetch(gatekeeperApiUrl + '/api/organization/members?orgId=' + encodeURIComponent(org.id), {",
  "  headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + orgSyncServiceToken }",
  "});",
  "if (!membersRes.ok) {",
  "  console.error('[fractal-email] members lookup failed for org ' + org.id + ': ' + membersRes.status);",
  "  return { recipients: [] };",
  "}",
  "const body = await membersRes.json();",
  "const members = Array.isArray(body && body.data) ? body.data : [];",
  "// Notifications go to the people who run the workspace; a member may hold several comma-separated roles",
  "const isOwnerOrAdmin = (m) => String(m.role || '').split(',').some((r) => ['owner', 'admin'].includes(r.trim().toLowerCase()));",
  "const recipients = [...new Set(members.filter(isOwnerOrAdmin).map((m) => String((m.user && m.user.email) || '').trim().toLowerCase()).filter(Boolean))];",
  "console.log('[fractal-email] resolved ' + recipients.length + ' owner and admin recipients of ' + members.length + ' members for ' + owner);",
  "return { recipients, workspaceName: String(org.name || owner) };",
].join("\n");

/**
 * The Herald category of each notification people can turn off, so each
 * owner or admin can unsubscribe from one kind without losing the rest.
 * Custom domain warnings stay uncategorized: losing a domain is not
 * something to opt out of
 */
export const FRACTAL_EMAIL_CATEGORIES = {
  "build-failed": "fractal.build-failures",
  "service-crashed": "fractal.service-alerts",
  "resource-warning": "fractal.service-alerts",
} as const;

/**
 * Render a Fractal notification and send it to each workspace recipient
 * through Herald, after checking every recipient against the Vortex email
 * suppression list (POST EMAIL_SUPPRESSION_LOOKUP_PATH with the worker's
 * VORTEX_API_KEY, which authorizes that lookup and nothing else).
 *
 * - The lookup runs before anything is sent, and a suppressed recipient is
 *   skipped (counted, never logged by address)
 * - A lookup that cannot complete is retried for up to
 *   SUPPRESSION_LOOKUP_WINDOW_MS; one that is refused (4xx) or answers
 *   something unreadable is not. If it still has no answer, the step warns
 *   with the reason and sends anyway, recording `suppressionCheck:
 *   "unavailable"`: the Vortex list is empty and nothing writes to it yet,
 *   while Herald refuses its own suppressed addresses (bounces, complaints,
 *   unsubscribes) on every send, so holding every notification on vortex-api
 *   would protect no one
 * - A lookup refused with 401 or 403 means the key itself is wrong, which no
 *   rollout fixes: the step also returns that status as `suppressionRefused`,
 *   and the workflow then raises EMAIL_SUPPRESSION_KEY_REJECTED for staff. A
 *   404, 429, 5xx, network error, or unreadable answer raises nothing
 * - With no key configured the check is off by design (the worker warns at
 *   boot), recorded as `suppressionCheck: "disabled"`
 * - A recipient with no address or one longer than MAX_EMAIL_LENGTH can be
 *   neither checked nor delivered: it is skipped and counted (`invalid`), and
 *   the count is logged
 * - A notification in a FRACTAL_EMAIL_CATEGORIES category is sent with that
 *   category: the template renders its unsubscribe link (told the category
 *   through its data), Herald fills in each recipient's own link and adds
 *   one-click unsubscribe headers, and a recipient who unsubscribed from the
 *   category is answered `skipped`, counted as `unsubscribed`, not as a failure
 */
const SEND_FRACTAL_EMAIL_SOURCE = [
  "const { recipients, eventType, service, project, owner, workspaceName, phase, image, commit, memory_limit, memory_usage, domain, deadline, fractalAppUrl, emailRenderSecret, heraldUrl, heraldKey, heraldSender, senderAddress, vortexApiUrl, vortexApiKey } = input;",
  "if (!recipients || recipients.length === 0) return { sent: 0 };",
  "if (!heraldUrl || !heraldKey) {",
  "  console.error('[fractal-email] Herald not configured');",
  "  return { sent: 0, reason: 'no-email-provider' };",
  "}",
  "",
  "let templateId;",
  "if (eventType.includes('build.failed')) templateId = 'build-failed';",
  "else if (eventType.includes('service.crashed')) templateId = 'service-crashed';",
  "else if (eventType.includes('service.resource_warning')) templateId = 'resource-warning';",
  "else if (eventType.includes('domain.verification_failing')) templateId = 'domain-verification-failing';",
  "else if (eventType.includes('domain.released')) templateId = 'domain-released';",
  "else return { sent: 0, reason: 'unknown event type' };",
  `const category = (${JSON.stringify(FRACTAL_EMAIL_CATEGORIES)})[templateId];`,
  "",
  "// Fractal's service page lives at /@<workspace>/<project>/services/<service> (Omni URL grammar)",
  "const fractalUrl = fractalAppUrl + '/@' + encodeURIComponent(String(owner).toLowerCase()) + '/' + encodeURIComponent(project) + '/services/' + encodeURIComponent(service);",
  "const templateData = { serviceName: service, projectName: project, commitSha: commit, fractalUrl, imageTag: image?.split(':').pop() };",
  "if (memory_limit) templateData.memoryLimit = memory_limit;",
  "if (memory_usage) templateData.memoryUsage = memory_usage;",
  "if (domain) templateData.domain = domain;",
  "if (deadline) templateData.deadline = deadline;",
  "// The footer says why the reader gets this (they run the workspace) and, in a category, links to unsubscribe from it",
  "templateData.workspaceName = workspaceName || String(owner);",
  "if (category) templateData.category = category;",
  "",
  "// Check every recipient against the Vortex suppression list before anything is sent",
  "const normalize = (email) => String(email || '').trim().toLowerCase();",
  "// No address, or one longer than any real one, can be neither checked nor delivered",
  `const isValid = (address) => address !== '' && address.length <= ${MAX_EMAIL_LENGTH};`,
  "const suppressed = new Set();",
  "let suppressionCheck = 'checked';",
  "let suppressionRefused = 0;",
  "if (!vortexApiUrl || !vortexApiKey) {",
  "  suppressionCheck = 'disabled';",
  "  console.warn('[fractal-email] VORTEX_API_KEY not set, sending without the Vortex suppression check (Herald still refuses its suppressed addresses)');",
  "} else {",
  "  // Retry a lookup that cannot complete (a vortex-api restart or rollout) until its window closes; a refused or unreadable one is final",
  "  const lookup = async (emails) => {",
  `    const deadline = Date.now() + ${SUPPRESSION_LOOKUP_WINDOW_MS};`,
  "    let failure = 'no answer';",
  "    for (let attempt = 0; Date.now() < deadline; attempt++) {",
  `      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(250 * 2 ** (attempt - 1), ${SUPPRESSION_LOOKUP_ATTEMPT_MS}, Math.max(0, deadline - Date.now()))));`,
  "      const left = deadline - Date.now();",
  "      if (left <= 0) break;",
  "      let res;",
  "      try {",
  `        res = await fetch(vortexApiUrl + '${EMAIL_SUPPRESSION_LOOKUP_PATH}', {`,
  "          method: 'POST',",
  "          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + vortexApiKey },",
  "          body: JSON.stringify({ emails }),",
  `          signal: AbortSignal.timeout(Math.min(${SUPPRESSION_LOOKUP_ATTEMPT_MS}, left))`,
  "        });",
  "      } catch (err) {",
  "        failure = (err && err.name) || 'a network error';",
  "        continue;",
  "      }",
  "      if (res.ok) {",
  "        const body = await res.json().catch(() => null);",
  "        if (body && Array.isArray(body.suppressed)) return { suppressed: body.suppressed };",
  "        return { failure: 'an unreadable answer' };",
  "      }",
  "      failure = 'status ' + res.status;",
  "      // A 401 or 403 is a key mismatch, not an outage",
  "      if (res.status === 401 || res.status === 403) return { failure, refused: res.status };",
  "      if (res.status !== 404 && res.status !== 429 && res.status < 500) return { failure };",
  "    }",
  "    return { failure };",
  "  };",
  "  const emails = [...new Set(recipients.map(normalize))].filter(isValid);",
  "  let failure = '';",
  `  for (let i = 0; i < emails.length && !failure; i += ${MAX_EMAIL_SUPPRESSION_LOOKUP}) {`,
  `    const result = await lookup(emails.slice(i, i + ${MAX_EMAIL_SUPPRESSION_LOOKUP}));`,
  "    if (result.failure) {",
  "      failure = result.failure;",
  "      suppressionRefused = result.refused || 0;",
  "    } else for (const email of result.suppressed) suppressed.add(normalize(email));",
  "  }",
  "  if (failure) {",
  "    // Herald still refuses the addresses it suppresses on every send, so an unreachable list does not hold the notification back",
  "    suppressionCheck = 'unavailable';",
  "    console.warn('[fractal-email] suppression lookup unavailable (' + failure + '), sending with Herald suppressions only');",
  "  }",
  "}",
  "",
  "// Fractal notifications send from a dedicated, branded Fractal sender on the",
  "// DKIM-verified send.omni.dev domain, NOT the shared HERALD_SENDER_EMAIL_ADDRESS",
  "// (orders@) that other vortex workflows use. Herald's /messages accepts an",
  "// RFC 5322 name-addr, so the display name renders in the header while the bare",
  "// address passes the domain gate",
  "const from = 'Fractal <fractal@send.omni.dev>';",
  "let sent = 0;",
  "let skipped = 0;",
  "let unsubscribed = 0;",
  "let invalid = 0;",
  "for (const email of recipients) {",
  "  const address = normalize(email);",
  "  if (!isValid(address)) {",
  "    invalid++;",
  "    continue;",
  "  }",
  "  if (suppressed.has(address)) {",
  "    skipped++;",
  "    continue;",
  "  }",
  "  const renderRes = await fetch(fractalAppUrl + '/api/email/render', {",
  "    method: 'POST',",
  "    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + emailRenderSecret },",
  "    body: JSON.stringify({ templateId, templateData })",
  "  });",
  "  if (!renderRes.ok) {",
  "    const body = await renderRes.text().catch(() => '');",
  "    console.error('[fractal-email] render failed: ' + renderRes.status + ' ' + body);",
  "    continue;",
  "  }",
  "  const { html, subject } = await renderRes.json();",
  "",
  "  const sendRes = await fetch(heraldUrl + '/messages', {",
  "    method: 'POST',",
  "    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + heraldKey },",
  "    body: JSON.stringify({ to: email, from, subject, html, ...(category ? { category } : {}), idempotencyKey: eventType + ':' + service + ':' + (commit || phase || 'na') + ':' + email })",
  "  });",
  "  if (!sendRes.ok) {",
  "    const body = await sendRes.text().catch(() => '');",
  "    console.error('[fractal-email] herald failed: ' + sendRes.status + ' ' + body);",
  "    continue;",
  "  }",
  "  // A recipient who unsubscribed from this category: Herald sent nothing, by their choice",
  "  const answer = await sendRes.json().catch(() => null);",
  "  if (answer && answer.status === 'skipped') {",
  "    unsubscribed++;",
  "    continue;",
  "  }",
  "  sent++;",
  "}",
  "if (invalid > 0) console.warn('[fractal-email] skipped ' + invalid + ' invalid recipient addresses');",
  "if (skipped > 0) console.log('[fractal-email] skipped ' + skipped + ' suppressed recipients');",
  "if (unsubscribed > 0) console.log('[fractal-email] skipped ' + unsubscribed + ' recipients who unsubscribed from ' + category);",
  "// The workflow alerts staff on a refused lookup; the result carries only its status",
  "return { sent, suppressed: skipped, unsubscribed, invalid, suppressionCheck, ...(suppressionRefused ? { suppressionRefused } : {}) };",
].join("\n");

/**
 * System event-triggered workflow definitions seeded on startup.
 * These run under the platform organization and are triggered by CloudEvents
 * routed through the event routing rule table.
 */
export const eventWorkflows = [
  {
    name: "gatekeeper-email-send",
    description:
      "Render and send transactional emails triggered by Gatekeeper email events",
    definition: {
      version: "1.0",
      executor: "temporal",
      settings: {
        timeout: "2m",
        retryPolicy: {
          maxAttempts: 3,
          backoffCoefficient: 2,
          initialInterval: "1s",
          maxInterval: "30s",
        },
      },
      edges: [],
      steps: [
        {
          id: "trigger",
          type: "trigger",
          name: "Email Requested",
          position: { x: 0, y: 0 },
          trigger: {
            type: "event",
            config: {
              pattern: "gatekeeper.email.*",
              source: "omni.gatekeeper",
            },
          },
          next: "check-suppression",
        },
        {
          id: "check-suppression",
          type: "code",
          name: "Check Suppression List",
          position: { x: 0, y: 100 },
          code: {
            sandbox: "worker",
            inputs: {
              to: "{{ steps['trigger'].output.event.data.to }}",
              templateId: "{{ steps['trigger'].output.event.data.templateId }}",
              templateData:
                "{{ steps['trigger'].output.event.data.templateData }}",
              senderAddress:
                "{{ steps['trigger'].output.event.data.senderAddress }}",
            },
            source:
              "const { to, templateId, templateData, senderAddress } = input;\nreturn { suppressed: false, to, templateId, templateData, senderAddress };",
          },
          next: "check-not-suppressed",
        },
        {
          id: "check-not-suppressed",
          type: "condition",
          name: "Suppressed?",
          position: { x: 0, y: 200 },
          condition: {
            expression:
              "{{ steps['check-suppression'].output.suppressed === true }}",
            trueBranch: "end-suppressed",
            falseBranch: "render",
          },
        },
        {
          id: "render",
          type: "code",
          name: "Render Email Template",
          position: { x: 0, y: 300 },
          code: {
            sandbox: "worker",
            inputs: {
              templateId: "{{ steps['check-suppression'].output.templateId }}",
              templateData:
                "{{ steps['check-suppression'].output.templateData }}",
              gatekeeperApiUrl: "{{ env.AUTH_API_URL }}",
              emailRenderSecret: "{{ env.EMAIL_RENDER_SECRET }}",
            },
            source:
              "const { templateId, templateData, gatekeeperApiUrl, emailRenderSecret } = input;\nconst res = await fetch(`${gatekeeperApiUrl}/api/email/render`, {\n  method: 'POST',\n  headers: {\n    'Content-Type': 'application/json',\n    'Authorization': `Bearer ${emailRenderSecret}`\n  },\n  body: JSON.stringify({ templateId, templateData })\n});\nif (!res.ok) throw new Error(`Render failed: ${res.status}`);\nconst json = await res.json();\nreturn { html: json.html, subject: json.subject };",
          },
          next: "send",
        },
        {
          id: "send",
          type: "code",
          name: "Send via Herald",
          position: { x: 0, y: 400 },
          code: {
            sandbox: "worker",
            inputs: {
              to: "{{ steps['check-suppression'].output.to }}",
              senderAddress:
                "{{ steps['check-suppression'].output.senderAddress }}",
              html: "{{ steps.render.output.html }}",
              subject: "{{ steps.render.output.subject }}",
              heraldUrl: "{{ env.HERALD_API_URL }}",
              heraldKey: "{{ env.HERALD_API_KEY }}",
              heraldSender: "{{ env.HERALD_SENDER_EMAIL_ADDRESS }}",
            },
            source:
              // biome-ignore lint/suspicious/noTemplateCurlyInString: workflow script source, run later with its own template literals
              "const { to, senderAddress, html, subject, heraldUrl, heraldKey, heraldSender } = input;\nif (!heraldUrl || !heraldKey) throw new Error('Herald not configured');\nconst from = senderAddress || heraldSender || 'noreply@send.omni.dev';\nconst res = await fetch(`${heraldUrl}/messages`, {\n  method: 'POST',\n  headers: {\n    'Content-Type': 'application/json',\n    'Authorization': `Bearer ${heraldKey}`\n  },\n  body: JSON.stringify({ to, from, subject, html })\n});\nif (!res.ok) { const b = await res.text().catch(() => ''); throw new Error(`Herald failed: ${res.status} ${b}`); }\nconst json = await res.json();\nreturn { messageId: json.id };",
          },
          next: "end",
        },
        {
          id: "end",
          type: "stop",
          name: "Workflow Complete",
          position: { x: 0, y: 500 },
          stop: {
            status: "success",
            reason: "Email sent successfully",
          },
        },
        {
          id: "end-suppressed",
          type: "stop",
          name: "Email Suppressed",
          position: { x: 200, y: 300 },
          stop: {
            status: "success",
            reason: "Email suppressed",
          },
        },
      ],
    },
    routes: [
      {
        typePattern: "gatekeeper.email.*",
        sourcePattern: "omni.gatekeeper",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "fractal-email-send",
    description:
      "Email a Fractal workspace's owners and admins about service lifecycle events (build failed, service crashed, resource warnings, custom domain ownership warnings), each kind of alert in its own unsubscribe category",
    definition: {
      version: "1.0",
      executor: "temporal",
      settings: {
        timeout: "2m",
        retryPolicy: {
          maxAttempts: 3,
          backoffCoefficient: 2,
          initialInterval: "1s",
          maxInterval: "30s",
        },
      },
      edges: [],
      steps: [
        {
          id: "trigger",
          type: "trigger",
          name: "Fractal Event",
          position: { x: 0, y: 0 },
          trigger: {
            type: "event",
            config: {
              pattern: "fractal.*",
              source: "omni.fractal",
            },
          },
          next: "resolve-members",
        },
        {
          id: "resolve-members",
          type: "code",
          name: "Resolve Workspace Owners and Admins",
          position: { x: 0, y: 100 },
          code: {
            // Trusted platform-org system workflow: run in-process to avoid the
            // Bun Worker churn that segfaults the worker under load. Gated to
            // the platform org by the worker; non-platform orgs get "worker".
            sandbox: "native",
            inputs: {
              owner: "{{ steps['trigger'].output.event.data.owner }}",
              gatekeeperApiUrl: "{{ env.AUTH_API_URL }}",
              orgSyncServiceToken: "{{ env.ORG_SYNC_SERVICE_TOKEN }}",
            },
            source: RESOLVE_WORKSPACE_ADMINS_SOURCE,
          },
          next: "send-emails",
        },
        {
          id: "send-emails",
          type: "code",
          name: "Send Notification Emails",
          position: { x: 0, y: 200 },
          code: {
            // Trusted platform-org system workflow: in-process (see above).
            sandbox: "native",
            inputs: {
              recipients: "{{ steps['resolve-members'].output.recipients }}",
              eventType: "{{ steps['trigger'].output.event.type }}",
              service: "{{ steps['trigger'].output.event.data.service }}",
              project: "{{ steps['trigger'].output.event.data.project }}",
              owner: "{{ steps['trigger'].output.event.data.owner }}",
              workspaceName:
                "{{ steps['resolve-members'].output.workspaceName }}",
              phase: "{{ steps['trigger'].output.event.data.phase }}",
              image: "{{ steps['trigger'].output.event.data.image }}",
              commit: "{{ steps['trigger'].output.event.data.commit }}",
              memory_limit:
                "{{ steps['trigger'].output.event.data.memory_limit }}",
              memory_usage:
                "{{ steps['trigger'].output.event.data.memory_usage }}",
              domain: "{{ steps['trigger'].output.event.data.domain }}",
              deadline: "{{ steps['trigger'].output.event.data.deadline }}",
              fractalAppUrl: "{{ env.FRACTAL_APP_URL }}",
              emailRenderSecret: "{{ env.EMAIL_RENDER_SECRET }}",
              heraldUrl: "{{ env.HERALD_API_URL }}",
              heraldKey: "{{ env.HERALD_API_KEY }}",
              heraldSender: "{{ env.HERALD_SENDER_EMAIL_ADDRESS }}",
              senderAddress: "{{ env.SENDER_EMAIL_ADDRESS }}",
              // Suppression lookup: the worker's VORTEX_API_KEY is the key
              // this API checks as EMAIL_SUPPRESSION_LOOKUP_KEY. Keep the
              // input named so the worker's step log redacts it (`*ApiKey`)
              vortexApiUrl: "{{ env.VORTEX_API_URL }}",
              vortexApiKey: "{{ env.VORTEX_API_KEY }}",
            },
            source: SEND_FRACTAL_EMAIL_SOURCE,
            // Room for a full suppression lookup window plus the sends
            timeout: SEND_FRACTAL_EMAIL_TIMEOUT_MS,
          },
          next: "check-key-rejected",
        },
        {
          id: "check-key-rejected",
          type: "condition",
          name: "Suppression Lookup Refused?",
          position: { x: 0, y: 300 },
          condition: {
            // Set only to a refused status (401 or 403), so truthy means a key mismatch
            expression: "{{ steps['send-emails'].output.suppressionRefused }}",
            trueBranch: "alert-key-rejected",
            falseBranch: "end",
          },
        },
        {
          id: "alert-key-rejected",
          type: "event",
          name: "Alert Staff to the Key Mismatch",
          position: { x: 200, y: 400 },
          // Published straight to the event bus, so it needs no Vortex key;
          // fractal-staff-alert-send turns it into one email a day
          event: {
            operation: "emit",
            eventName: EMAIL_SUPPRESSION_KEY_REJECTED,
            payload: {
              status: "{{ steps['send-emails'].output.suppressionRefused }}",
            },
          },
          next: "end",
        },
        {
          id: "end",
          type: "stop",
          name: "Workflow Complete",
          position: { x: 0, y: 500 },
          stop: {
            status: "success",
            reason: "Fractal notification emails processed",
          },
        },
      ],
    },
    routes: [
      {
        typePattern: "fractal.*",
        sourcePattern: "omni.fractal",
        priority: 10,
        // Route only owner-carrying fractal events that have an email template:
        // build.failed, service.crashed, service.resource_warning. Owner-less
        // events (service.reconciled, rebuild_triggered, backup.*) can never
        // resolve a recipient, and deploy.succeeded is routine success with no
        // template (it 400d Herald on every deploy), so both are filtered out
        // here to avoid spawning a workflow run per event (a firehose that
        // crashed the worker). Staff alerts are excluded by type as well, so
        // one never reaches a workspace even if it carried an owner
        celCondition: [
          'has(event.data.owner) && event.data.owner != ""',
          'event.type != "fractal.deploy.succeeded"',
          ...FRACTAL_STAFF_ALERT_TYPES.map((type) => `event.type != "${type}"`),
        ].join(" && "),
      },
    ],
  },
  {
    name: "fractal-staff-alert-send",
    description:
      "Email Omni staff (the platform workspace's owners and admins) when a Fractal project deletion is held on its final backups, a backup fails, a backup policy's scheduled backups stall, a node pool runs low on capacity, or Vortex refuses the Fractal notifications' suppression lookup key. Never emails the workspace",
    definition: {
      version: "1.0",
      executor: "temporal",
      settings: {
        timeout: "2m",
        retryPolicy: {
          maxAttempts: 3,
          backoffCoefficient: 2,
          initialInterval: "1s",
          maxInterval: "30s",
        },
      },
      edges: [],
      steps: [
        {
          id: "trigger",
          type: "trigger",
          name: "Fractal Staff Alert",
          position: { x: 0, y: 0 },
          trigger: {
            type: "event",
            // The routes below narrow this to FRACTAL_STAFF_ALERT_TYPES and
            // EMAIL_SUPPRESSION_KEY_REJECTED
            config: {
              pattern: "fractal.*",
              source: "omni.fractal",
            },
          },
          next: "resolve-staff",
        },
        {
          id: "resolve-staff",
          type: "code",
          name: "Resolve Omni Staff",
          position: { x: 0, y: 100 },
          code: {
            // Trusted platform-org system workflow: in-process, like
            // fractal-email-send
            sandbox: "native",
            inputs: {
              // The platform workspace this workflow is seeded under
              staffOrgId: PLATFORM_ORG_ID ?? "",
              workspace: "{{ steps['trigger'].output.event.data.workspace }}",
              gatekeeperApiUrl: "{{ env.AUTH_API_URL }}",
              orgSyncServiceToken: "{{ env.ORG_SYNC_SERVICE_TOKEN }}",
            },
            source: RESOLVE_STAFF_SOURCE,
          },
          next: "send-alert",
        },
        {
          id: "send-alert",
          type: "code",
          name: "Send Staff Alert",
          position: { x: 0, y: 200 },
          code: {
            sandbox: "native",
            inputs: {
              event: "{{ steps['trigger'].output.event }}",
              recipients: "{{ steps['resolve-staff'].output.recipients }}",
              fractalAppUrl: "{{ env.FRACTAL_APP_URL }}",
              emailRenderSecret: "{{ env.EMAIL_RENDER_SECRET }}",
              heraldUrl: "{{ env.HERALD_API_URL }}",
              heraldKey: "{{ env.HERALD_API_KEY }}",
            },
            source: SEND_STAFF_ALERT_SOURCE,
          },
          next: "end",
        },
        {
          id: "end",
          type: "stop",
          name: "Workflow Complete",
          position: { x: 0, y: 300 },
          stop: {
            status: "success",
            reason: "Fractal staff alert processed",
          },
        },
      ],
    },
    // Routed on type alone: an alert whose project could not be found still
    // goes out, naming its namespace instead of linking a dashboard page
    routes: [
      ...FRACTAL_STAFF_ALERT_TYPES.map((typePattern) => ({
        typePattern,
        sourcePattern: "omni.fractal",
        priority: 10,
        celCondition: null,
      })),
      // Raised by fractal-email-send's event step under the platform workspace
      {
        typePattern: EMAIL_SUPPRESSION_KEY_REJECTED,
        sourcePattern: WORKFLOW_EVENT_SOURCE,
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "billing-staff-alert-send",
    description:
      "Email Omni staff (the platform workspace's owners and admins) when a product's orphan subscription reconciler finds subscriptions still charging with no live account or workspace, a billed period has hours with no usage recorded, or a courtesy credit invoice is created. Never emails a customer",
    definition: {
      version: "1.0",
      executor: "temporal",
      settings: {
        timeout: "2m",
        retryPolicy: {
          maxAttempts: 3,
          backoffCoefficient: 2,
          initialInterval: "1s",
          maxInterval: "30s",
        },
      },
      edges: [],
      steps: [
        {
          id: "trigger",
          type: "trigger",
          name: "Billing Staff Alert",
          position: { x: 0, y: 0 },
          trigger: {
            type: "event",
            // The routes below narrow this to BILLING_STAFF_ALERTS,
            // BILLING_METERING_ALERTS, and BILLING_COURTESY_ALERTS
            config: {
              pattern: "*.billing.*",
              source: "omni.*",
            },
          },
          next: "resolve-staff",
        },
        {
          id: "resolve-staff",
          type: "code",
          name: "Resolve Omni Staff",
          position: { x: 0, y: 100 },
          code: {
            // Trusted platform-org system workflow: in-process, like
            // fractal-staff-alert-send, whose staff lookup it shares. A billing
            // alert names no workspace, so no recipient is marked a member
            sandbox: "native",
            inputs: {
              staffOrgId: PLATFORM_ORG_ID ?? "",
              workspace: "",
              label: "billing-staff-alert",
              gatekeeperApiUrl: "{{ env.AUTH_API_URL }}",
              orgSyncServiceToken: "{{ env.ORG_SYNC_SERVICE_TOKEN }}",
            },
            source: RESOLVE_STAFF_SOURCE,
          },
          next: "send-alert",
        },
        {
          id: "send-alert",
          type: "code",
          name: "Send Billing Alert",
          position: { x: 0, y: 200 },
          code: {
            sandbox: "native",
            inputs: {
              event: "{{ steps['trigger'].output.event }}",
              recipients: "{{ steps['resolve-staff'].output.recipients }}",
              heraldUrl: "{{ env.HERALD_API_URL }}",
              heraldKey: "{{ env.HERALD_API_KEY }}",
            },
            source: SEND_BILLING_ALERT_SOURCE,
          },
          next: "end",
        },
        {
          id: "end",
          type: "stop",
          name: "Workflow Complete",
          position: { x: 0, y: 300 },
          stop: {
            status: "success",
            reason: "Billing staff alert processed",
          },
        },
      ],
    },
    routes: [
      ...BILLING_STAFF_ALERTS,
      ...BILLING_METERING_ALERTS,
      ...BILLING_COURTESY_ALERTS,
    ].map(({ type, source }) => ({
      typePattern: type,
      sourcePattern: source,
      priority: 10,
      celCondition: null,
    })),
  },
  {
    name: "halo-order-confirmed",
    description:
      "Send buyer receipt and seller notification emails when a Halo order is confirmed",
    // Imported JSON definition (canonical, verified in prod). Cast to match the
    // inline literal entries above; the seed only reads `.edges`, `.steps`, and
    // `.executor` off it.
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: withHtmlRenderer(haloOrderConfirmed) as any,
    routes: [
      {
        typePattern: "halo.order.confirmed",
        sourcePattern: "omni.halo",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "halo-order-shipped",
    description:
      "Tell a Halo buyer their order shipped, with tracking when the store has it",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: withHtmlRenderer(haloOrderShipped) as any,
    routes: [
      {
        typePattern: "halo.fulfillment.shipped",
        sourcePattern: "omni.halo",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "halo-fulfillment-submission-failed",
    description:
      "Tell a Halo store owner when a paid order was not sent to the supplier or was put on hold",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: withHtmlRenderer(haloFulfillmentSubmissionFailed) as any,
    routes: [
      {
        typePattern: "halo.fulfillment.submission_failed",
        sourcePattern: "omni.halo",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "halo-subscription-payment-failed",
    description:
      "Notify a Halo storefront subscriber to update their payment method when a renewal payment fails",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: withHtmlRenderer(haloSubscriptionPaymentFailed) as any,
    routes: [
      {
        typePattern: "halo.subscription.payment_failed",
        sourcePattern: "omni.halo",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "halo-subscription-canceled",
    description:
      "Send a Halo storefront subscriber a cancellation confirmation when their subscription is canceled",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: withHtmlRenderer(haloSubscriptionCanceled) as any,
    routes: [
      {
        typePattern: "halo.subscription.canceled",
        sourcePattern: "omni.halo",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "crystal-donation-received",
    description:
      "Send a donor receipt and a creator notification when a Crystal donation is received",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: crystalDonationReceived as any,
    routes: [
      {
        typePattern: "crystal.donation.received",
        sourcePattern: "omni.crystal",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "crystal-digital-purchase",
    description:
      "Send a buyer receipt (with download link) and a creator sale notice for a Crystal digital-product purchase",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: crystalDigitalPurchase as any,
    routes: [
      {
        typePattern: "crystal.digital_product.purchased",
        sourcePattern: "omni.crystal",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "crystal-sponsorship-created",
    description:
      "Send a sponsor receipt and a creator notification when a Crystal sponsorship is created",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: crystalSponsorshipCreated as any,
    routes: [
      {
        typePattern: "crystal.sponsorship.created",
        sourcePattern: "omni.crystal",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "crystal-sponsorship-renewed",
    description: "Send a sponsor receipt when a Crystal sponsorship renews",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: crystalSponsorshipRenewed as any,
    routes: [
      {
        typePattern: "crystal.sponsorship.renewed",
        sourcePattern: "omni.crystal",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "crystal-sponsorship-cancelled",
    description:
      "Send a sponsor a cancellation confirmation when a Crystal sponsorship is cancelled",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: crystalSponsorshipCancelled as any,
    routes: [
      {
        typePattern: "crystal.sponsorship.cancelled",
        sourcePattern: "omni.crystal",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "crystal-sponsorship-payment-failed",
    description:
      "Send a sponsor an action-required dunning notice when a Crystal sponsorship payment fails",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: crystalSponsorshipPaymentFailed as any,
    routes: [
      {
        typePattern: "crystal.sponsorship.payment_failed",
        sourcePattern: "omni.crystal",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "crystal-bounty-funded",
    description:
      "Send a funder receipt and a creator notification when a Crystal bounty is funded",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: crystalBountyFunded as any,
    routes: [
      {
        typePattern: "crystal.bounty.funded",
        sourcePattern: "omni.crystal",
        priority: 10,
        celCondition: null,
      },
    ],
  },
];

/**
 * Workflows this seed switches off at boot (kept with their run history, routing
 * disabled), so retiring one is a reviewed change here rather than a manual DB
 * edit. `gatekeeper-user-to-mantle` copied every new Omni account into Mantle as
 * a person: a CRM holds relationships, not a product's whole userbase (product
 * users reach Herald through the consent ledger instead), and every run since
 * 2026-05 had failed
 */
export const RETIRED_EVENT_WORKFLOWS: readonly string[] = [
  "gatekeeper-user-to-mantle",
];

/**
 * Seed system event-triggered workflows and their routing rules for the platform organization.
 * Idempotent: finds by name + organizationId, inserts if missing, updates if present.
 */
async function seedEventWorkflows(
  // biome-ignore lint/suspicious/noExplicitAny: drizzle db instance type varies by driver
  db: any,
  organizationId: string,
) {
  let seeded = 0;

  for (const wf of eventWorkflows) {
    const { routes, ...workflowData } = wf;

    // Auto-generate edges from step `next` fields if edges array is empty
    if (
      workflowData.definition.edges.length === 0 &&
      workflowData.definition.steps.length > 0
    ) {
      const edges: { source: string; target: string }[] = [];
      for (const step of workflowData.definition.steps) {
        const next = (step as Record<string, unknown>).next as
          | string
          | string[]
          | undefined;
        if (typeof next === "string") {
          edges.push({ source: step.id, target: next });
        } else if (Array.isArray(next)) {
          for (const target of next) {
            edges.push({ source: step.id, target });
          }
        }
        // Condition steps: trueBranch / falseBranch
        const condition = (step as Record<string, unknown>).condition as
          | { trueBranch?: string; falseBranch?: string }
          | undefined;
        if (condition?.trueBranch) {
          edges.push({
            source: step.id,
            target: condition.trueBranch,
            ...({ sourceHandle: "true" } as Record<string, string>),
          });
        }
        if (condition?.falseBranch) {
          edges.push({
            source: step.id,
            target: condition.falseBranch,
            ...({ sourceHandle: "false" } as Record<string, string>),
          });
        }
      }
      (workflowData.definition as { edges: typeof edges }).edges = edges;
    }

    const existing = await db.query.workflowTable.findFirst({
      where: and(
        eq(workflowTable.name, workflowData.name),
        eq(workflowTable.organizationId, organizationId),
      ),
      columns: { id: true },
    });

    let workflowId: string;

    if (existing) {
      await db
        .update(workflowTable)
        .set({
          definition: workflowData.definition,
          description: workflowData.description,
          isActive: true,
          executor:
            (workflowData.definition as { executor?: string }).executor ??
            "temporal",
        })
        .where(eq(workflowTable.id, existing.id));

      workflowId = existing.id;
    } else {
      const [inserted] = await db
        .insert(workflowTable)
        .values({
          ...workflowData,
          organizationId,
          isActive: true,
          executor:
            (workflowData.definition as { executor?: string }).executor ??
            "temporal",
        })
        .returning({ id: workflowTable.id });

      workflowId = inserted.id;
    }

    // Upsert routing rules
    for (const route of routes) {
      const existingRule = await db.query.eventRoutingRuleTable.findFirst({
        where: and(
          eq(eventRoutingRuleTable.workflowId, workflowId),
          eq(eventRoutingRuleTable.typePattern, route.typePattern),
          eq(eventRoutingRuleTable.organizationId, organizationId),
        ),
        columns: { id: true },
      });

      if (existingRule) {
        await db
          .update(eventRoutingRuleTable)
          .set({
            sourcePattern: route.sourcePattern,
            priority: route.priority,
            celCondition: route.celCondition,
            enabled: true,
          })
          .where(eq(eventRoutingRuleTable.id, existingRule.id));
      } else {
        await db.insert(eventRoutingRuleTable).values({
          workflowId,
          organizationId,
          typePattern: route.typePattern,
          sourcePattern: route.sourcePattern,
          priority: route.priority,
          celCondition: route.celCondition,
          enabled: true,
        });
      }
    }

    seeded++;
  }

  const retired = await db
    .update(workflowTable)
    .set({ isActive: false })
    .where(
      and(
        inArray(workflowTable.name, [...RETIRED_EVENT_WORKFLOWS]),
        eq(workflowTable.organizationId, organizationId),
        eq(workflowTable.isActive, true),
      ),
    )
    .returning({ id: workflowTable.id, name: workflowTable.name });

  if (retired.length > 0) {
    await db
      .update(eventRoutingRuleTable)
      .set({ enabled: false })
      .where(
        inArray(
          eventRoutingRuleTable.workflowId,
          retired.map((r: { id: string }) => r.id),
        ),
      );
  }

  // biome-ignore lint/suspicious/noConsole: Seed script logging
  console.log(
    `Seeded ${seeded} event workflows${retired.length > 0 ? `, retired ${retired.map((r: { name: string }) => r.name).join(", ")}` : ""}`,
  );
}

export default seedEventWorkflows;
