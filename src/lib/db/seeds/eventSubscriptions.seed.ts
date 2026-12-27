import { and, eq, inArray } from "drizzle-orm";

import {
  AETHER_IDP_WEBHOOK_SECRET,
  AI_SAMPLES_WEBHOOK_SECRET,
  ARBOR_API_URL,
  ARBOR_BILLING_WEBHOOK_SECRET,
  ARBOR_IDP_WEBHOOK_SECRET,
  ASPEN_API_URL,
  ASPEN_DECISION_WEBHOOK_SECRET,
  ASPEN_IDP_WEBHOOK_SECRET,
  AURA_API_URL,
  AURA_IDP_WEBHOOK_SECRET,
  BACKFEED_API_URL,
  BACKFEED_BILLING_WEBHOOK_SECRET,
  BACKFEED_IDP_WEBHOOK_SECRET,
  BEACON_API_URL,
  BEACON_GATEWAY_URL,
  BEACON_IDP_WEBHOOK_SECRET,
  BIFROST_API_URL,
  BIFROST_BILLING_WEBHOOK_SECRET,
  BIFROST_IDP_WEBHOOK_SECRET,
  BILLING_BASE_URL,
  BLINK_API_URL,
  BLINK_HEIMDALL_WEBHOOK_SECRET,
  BLINK_IDP_WEBHOOK_SECRET,
  BLOSSOM_API_URL,
  BLOSSOM_IDP_WEBHOOK_SECRET,
  CHANNEL_API_URL,
  CHANNEL_IDP_WEBHOOK_SECRET,
  CHRONICLE_API_URL,
  CHRONICLE_IDP_WEBHOOK_SECRET,
  CHRONICLE_WEBHOOK_SECRET,
  CONSENT_SOURCES_WEBHOOK_SECRET,
  CRYSTAL_API_URL,
  CRYSTAL_IDP_WEBHOOK_SECRET,
  EYRIE_API_URL,
  EYRIE_IDP_WEBHOOK_SECRET,
  FACET_API_URL,
  FACET_IDP_WEBHOOK_SECRET,
  FIREFLY_API_URL,
  FIREFLY_IDP_WEBHOOK_SECRET,
  FRACTAL_API_URL,
  FRACTAL_IDP_WEBHOOK_SECRET,
  FRACTAL_OPERATOR_WEBHOOK_SECRET,
  FRACTAL_OPERATOR_WEBHOOK_URL,
  GAIA_API_URL,
  GAIA_IDP_WEBHOOK_SECRET,
  GROVE_API_URL,
  GROVE_IDP_WEBHOOK_SECRET,
  HALCYON_API_URL,
  HALCYON_ARBOR_EVENTS_SECRET,
  HALCYON_FORGE_URL,
  HALCYON_IDP_WEBHOOK_SECRET,
  HALO_API_URL,
  HALO_IDP_WEBHOOK_SECRET,
  HERALD_API_URL,
  HERALD_IDP_WEBHOOK_SECRET,
  IDP_WEBHOOK_SECRET,
  KEYSTONE_API_URL,
  KEYSTONE_IDP_WEBHOOK_SECRET,
  LAUNCHPAD_API_URL,
  LAUNCHPAD_IDP_WEBHOOK_SECRET,
  LYRA_API_URL,
  LYRA_IDP_WEBHOOK_SECRET,
  MANIFOLD_API_URL,
  MANIFOLD_IDP_WEBHOOK_SECRET,
  MANTLE_API_URL,
  MANTLE_HALO_PARTNERS_WEBHOOK_SECRET,
  MANTLE_HERALD_EVENTS_WEBHOOK_SECRET,
  MANTLE_IDP_WEBHOOK_SECRET,
  MANTLE_KEYSTONE_EVENTS_WEBHOOK_SECRET,
  MANTLE_OMNI_PARTNERS_WEBHOOK_SECRET,
  MANTLE_SIGNET_WEBHOOK_SECRET,
  MARKETING_CONSENT_WEBHOOK_SECRET,
  MASTIC_API_URL,
  MASTIC_IDP_WEBHOOK_SECRET,
  MOMENT_API_URL,
  MOMENT_IDP_WEBHOOK_SECRET,
  MYFI_API_URL,
  MYFI_IDP_WEBHOOK_SECRET,
  MYFI_MANTLE_WEBHOOK_SECRET,
  NANO_API_URL,
  NANO_IDP_WEBHOOK_SECRET,
  OMNI_API_URL,
  PRISM_API_URL,
  PRISM_IDP_WEBHOOK_SECRET,
  RESONANCE_API_URL,
  RESONANCE_IDP_WEBHOOK_SECRET,
  RUNA_API_URL,
  RUNA_BILLING_WEBHOOK_SECRET,
  RUNA_IDP_WEBHOOK_SECRET,
  SIGNET_API_URL,
  SIGNET_IDP_WEBHOOK_SECRET,
  SYNAPSE_API_URL,
  SYNAPSE_BILLING_WEBHOOK_SECRET,
  SYNAPSE_GATEWAY_URL,
  SYNAPSE_IDP_WEBHOOK_SECRET,
  TRELLIS_API_URL,
  TRELLIS_BILLING_WEBHOOK_SECRET,
  TRELLIS_IDP_WEBHOOK_SECRET,
  VERIFICATION_WEBHOOK_SECRET,
  VORTEX_BILLING_WEBHOOK_SECRET,
  VORTEX_PUBLIC_URL,
} from "lib/config/env.config";
import { eventSubscriptionTable } from "lib/db/schema";
import { targetColumns } from "lib/subscriptions/targetUrl";

/**
 * Retry policy for a delivery that erases personal data when a person withdraws
 * a consent (AI training samples). The column default, 5 retries from 1 second,
 * is spent in about 30 seconds, so a receiver restart would drop the erasure
 * for good. Account and workspace deletions use {@link DELETION_RETRY_POLICY}.
 * vortex-worker caps a delivery at 10 attempts and one backoff at 1 hour,
 * so 9 retries from 5 minutes keep trying for about 6 hours. A delivery that
 * still fails is dead-lettered (status `dlq`), which the worker logs at error
 * and reports to Sentry (one issue per subscription), and can be redelivered
 */
export const ERASURE_RETRY_POLICY = {
  maxRetries: 9,
  initialBackoffMs: 5 * 60 * 1000,
  backoffMultiplier: 2,
} as const;

/** The deletions every product acts on, whose loss leaves data behind */
export const DELETION_EVENT_TYPES = [
  "gatekeeper.user.deleted",
  "gatekeeper.organization.deleted",
] as const;

/**
 * Retry policy for every account and workspace deletion subscription, applied
 * by {@link raiseDeletionRetryPolicy}. A subscription has one backoff curve, so
 * a steep one does both jobs: retries after about 5 seconds, 30 seconds, 3
 * minutes and 18 minutes clear a restart quickly, then vortex-worker's 1 hour
 * ceiling on a backoff makes the other 24 hourly, for 19 to 24 hours in all
 * (jitter only shortens an hourly wait). vortex-worker allows a deletion 30
 * attempts and any other event 10
 */
export const DELETION_RETRY_POLICY = {
  maxRetries: 28,
  initialBackoffMs: 5_000,
  backoffMultiplier: 6,
} as const;

/**
 * Reshape a product CloudEvent envelope into Chronicle's flat ingest schema.
 * Product-agnostic: `product`/`action` are derived from the `omni.<product>`
 * source and `<product>.<entity>.<verb>` type, so the same transform serves
 * every enriched producer.
 *
 * Notes:
 * - `data.organizationId` (the customer org carried in the event payload) is
 *   used, not the envelope `organizationid` (which is the platform org the
 *   producer's API key resolves to).
 * - `product`/`action` are derived from the `omni.<product>` source and the
 *   `<product>.<entity>.<verb>` type.
 * - actor/resource fields come from the producer-enriched payload; JSONata omits
 *   keys whose value is absent, so system (actorless) events stay valid.
 *
 * IMPORTANT: key order must match Chronicle's ingest `eventPayloadSchema`
 * property order. Chronicle verifies the HMAC over `JSON.stringify` of its
 * Elysia-parsed body, which re-serializes fields in schema order; if this
 * transform emits keys in a different order the signatures will not match and
 * deliveries fail with 401. Do not reorder without updating Chronicle.
 */
const CHRONICLE_TRANSFORM = [
  "{",
  '  "organizationId": data.organizationId,',
  '  "product": $substringAfter(source, "omni."),',
  '  "actorId": data.actorId,',
  '  "actorIdpId": data.actorIdpId,',
  '  "actorName": data.actorName,',
  '  "actorEmail": data.actorEmail,',
  '  "action": $substringAfter(type, $substringAfter(source, "omni.") & "."),',
  '  "resourceType": data.resourceType,',
  '  "resourceId": subject,',
  '  "resourceName": data.resourceName,',
  '  "traceId": correlationid,',
  '  "metadata": data',
  "}",
].join("\n");

/**
 * System webhook subscriptions seeded on startup under the platform
 * organization. Idempotent: matched by (organizationId, name).
 *
 * The Chronicle subscription forwards product audit/activity events to
 * Chronicle's ingest endpoint. It is only seeded when the shared ingest URL and
 * HMAC secret are configured; otherwise it is skipped so Vortex still boots.
 */
/**
 * Build a Chronicle forwarding subscription scoped to a single enriched
 * producer. Only products that enrich their events with actor/resource metadata
 * (via `@omnidotdev/providers` `eventMeta`) should be added here.
 */
const chronicleSubscription = (
  name: string,
  product: string,
  // defaults to the whole product stream; pass a narrower glob to forward only
  // a subset of a product's event types (see Herald below)
  typePattern = `${product}.*`,
) => ({
  name,
  description: `Forward ${product} audit/activity events to Chronicle's ingest endpoint`,
  sourcePattern: `omni.${product}`,
  typePattern,
  targetUrl: `${CHRONICLE_API_URL}/ingest/event`,
  hmacSecret: CHRONICLE_WEBHOOK_SECRET,
  // matches Chronicle's expected header and is the column default; set
  // explicitly for clarity
  signatureHeader: "x-vortex-signature",
  payloadMode: "envelope",
  transform: CHRONICLE_TRANSFORM,
});

/**
 * Herald forwards only its audit event types to Chronicle, NOT its high-volume
 * `herald.message.*` delivery telemetry (up to 1M/mo on Pro), which is delivery
 * data (already in Herald's own store) and would flood the audit log. Because
 * `matchGlobPattern` treats `*` as `.*`, a single `herald.*` cannot exclude
 * `herald.message.*`, so one subscription is seeded per audited entity. Names
 * are stable so re-seeding updates the same rows in place.
 */
export const HERALD_CHRONICLE_SUBSCRIPTIONS = [
  {
    name: "chronicle-audit-log-herald-domains",
    typePattern: "herald.sending_domain.*",
  },
  { name: "chronicle-audit-log-herald-keys", typePattern: "herald.api_key.*" },
] as const;

/**
 * The workspace actions people take in Halcyon, forwarded to Chronicle: sites,
 * monitoring settings, webhook secret reveals, deleted audits, finding
 * ignores, API keys, report share links, repositories and GitHub accounts,
 * requested fix pull requests, self-healing, dependency update and Runa
 * project settings. Each is an exact type, never a pattern, so Halcyon's
 * machine events (`halcyon.audit.*`, `halcyon.finding.detected`,
 * `halcyon.monitoring.alert`, `halcyon.remediation.*`,
 * `halcyon.pull_request.opened`, `halcyon.dependency_update.*`, the circuit
 * breaker's `halcyon.selfheal.paused`, and any added later) can never reach
 * the audit log. Mirrors `HALCYON_AUDIT_EVENT_TYPES` in halcyon-api
 */
export const HALCYON_AUDIT_EVENT_TYPES = [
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
] as const;

/**
 * One subscription per audited type. Names are stable so re-seeding updates
 * the same rows in place
 */
export const HALCYON_CHRONICLE_SUBSCRIPTIONS = HALCYON_AUDIT_EVENT_TYPES.map(
  (type) => ({
    name: `chronicle-audit-log-${type.replace(/[._]/g, "-")}`,
    typePattern: type,
  }),
);

/**
 * Deliver a Fractal billing event to the operator's webhook so it scales the
 * owner's workspaces to zero (on suspend) or restores them (on resume). The
 * operator verifies the HMAC signature on these routes and refuses unsigned or
 * mismatched deliveries, so the secret must match the operator's
 * FRACTAL_PLATFORM_WEBHOOK_SECRET. payloadMode "data" (the column default)
 * delivers the flat event.data the operator deserializes.
 */
const operatorBillingSubscription = (
  name: string,
  typePattern: string,
  path: string,
) => ({
  name,
  description: `Deliver ${typePattern} to the Fractal operator (${path})`,
  sourcePattern: "omni.aether",
  typePattern,
  targetUrl: `${FRACTAL_OPERATOR_WEBHOOK_URL}${path}`,
  hmacSecret: FRACTAL_OPERATOR_WEBHOOK_SECRET as string,
  signatureHeader: "x-vortex-signature",
  payloadMode: "data",
  transform: null,
});

/**
 * Deliver Crystal verification lifecycle events to Herald, which emails the
 * workspace owner(s) on expiry, reminders, approval, and revocation. Signed with
 * VERIFICATION_WEBHOOK_SECRET, which must equal Herald's VERIFICATION_WEBHOOK_SECRET.
 * payloadMode "envelope" so Herald reads the CloudEvents type/subject/data directly
 */
const heraldVerificationSubscription = () => ({
  name: "herald-crystal-verification",
  description:
    "Deliver crystal.organization_verification.* to Herald for owner email",
  sourcePattern: "omni.crystal",
  typePattern: "crystal.organization_verification.*",
  targetUrl: `${HERALD_API_URL}/webhooks/verification`,
  hmacSecret: VERIFICATION_WEBHOOK_SECRET as string,
  signatureHeader: "x-vortex-signature",
  payloadMode: "envelope",
  transform: null,
});

/**
 * Deliver what the Synapse AI gateway needs to erase a person's opt-in AI
 * training samples: `platform.consent.changed` (the gateway acts on an
 * `ai_training` withdrawal, "Help improve Omni's AI" turned off on any surface)
 * and `gatekeeper.user.deleted` (account deletion). omni-api is the consent
 * ledger (source omni.platform). Both go to the gateway's
 * /webhooks/ai-samples, signed with AI_SAMPLES_WEBHOOK_SECRET, which must equal
 * the gateway's. Envelope mode so it reads the CloudEvents type and data
 * directly. Replaces facet-platform-consent: Facet keeps no samples of its own.
 * Both retry for hours (`ERASURE_RETRY_POLICY`, and `DELETION_RETRY_POLICY` for
 * the deletion), so a gateway restart does not lose an erasure
 */
export const synapseAiSamplesSubscriptions = ({
  gatewayUrl,
  secret,
}: {
  gatewayUrl: string;
  secret: string;
}) => {
  const targetUrl = `${gatewayUrl.replace(/\/+$/, "")}/webhooks/ai-samples`;
  return [
    {
      name: "synapse-ai-samples-consent",
      description:
        "Deliver platform.consent.changed to the Synapse gateway to erase a person's AI training samples when they turn off Help improve Omni's AI",
      sourcePattern: "omni.platform",
      typePattern: "platform.consent.changed",
      targetUrl,
      hmacSecret: secret,
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
      ...ERASURE_RETRY_POLICY,
    },
    {
      name: "synapse-ai-samples-user-deleted",
      description:
        "Deliver gatekeeper.user.deleted to the Synapse gateway to erase a deleted account's AI training samples",
      sourcePattern: "omni.gatekeeper",
      typePattern: "gatekeeper.user.deleted",
      targetUrl,
      hmacSecret: secret,
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    },
  ];
};

/**
 * Deliver platform consent changes to Herald, which enforces a marketing_email
 * opt-out by suppressing the user's address tenant-wide (non-destructive).
 * omni-api is the authoritative ledger and the producer (source omni.platform);
 * Herald resolves the subject to its email via Gatekeeper, since it keys on
 * address. Signed with MARKETING_CONSENT_WEBHOOK_SECRET, which must equal
 * Herald's MARKETING_CONSENT_WEBHOOK_SECRET. payloadMode "envelope" so Herald
 * reads the CloudEvents type/subject/data directly
 */
const heraldMarketingConsentSubscription = () => ({
  name: "herald-marketing-consent",
  description:
    "Deliver platform.consent.changed to Herald for marketing_email opt-out suppression",
  sourcePattern: "omni.platform",
  typePattern: "platform.consent.changed",
  targetUrl: `${HERALD_API_URL}/webhooks/consent`,
  hmacSecret: MARKETING_CONSENT_WEBHOOK_SECRET as string,
  signatureHeader: "x-vortex-signature",
  payloadMode: "envelope",
  transform: null,
});

/**
 * Deliver the consent sources to omni-api, the authoritative consent ledger, so
 * every surface where a person opts in or out lands in one place:
 * - `gatekeeper.user.created` carries the sign-up checkbox
 *   (`marketingConsentAccepted`); omni-api records a `signup` grant only when
 *   the person has no `marketing_email` record yet
 * - `gatekeeper.user.deleted` withdraws every consent purpose for the deleted
 *   account (source `account_deletion`), and each withdrawal omni-api
 *   announces makes the products erase what they kept under it (the Synapse
 *   gateway, which also erases on the deletion itself, its AI training samples).
 *   It retries for hours (`DELETION_RETRY_POLICY`), so an omni-api restart does
 *   not lose the withdrawal
 * - `herald.contact.unsubscribed` carries an email unsubscribe; omni-api
 *   records an `email_unsubscribe` withdrawal only for the Omni marketing
 *   tenant and audience
 *
 * All go to `/webhooks/consent-sources`, signed `x-vortex-signature` with
 * CONSENT_SOURCES_WEBHOOK_SECRET, which must equal omni-api's
 * CONSENT_SOURCES_WEBHOOK_SECRET. payloadMode "envelope" so omni-api reads the
 * CloudEvents type/source/subject/data directly
 */
export const consentSourcesSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) => {
  const targetUrl = `${apiUrl.replace(/\/+$/, "")}/webhooks/consent-sources`;

  return [
    {
      name: "omni-api-consent-signup",
      description:
        "Deliver gatekeeper.user.created to omni-api to record a sign-up marketing_email opt-in",
      sourcePattern: "omni.gatekeeper",
      typePattern: "gatekeeper.user.created",
      targetUrl,
      hmacSecret: secret,
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    },
    {
      name: "omni-api-consent-account-deleted",
      description:
        "Deliver gatekeeper.user.deleted to omni-api to withdraw every consent of the deleted account",
      sourcePattern: "omni.gatekeeper",
      typePattern: "gatekeeper.user.deleted",
      targetUrl,
      hmacSecret: secret,
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    },
    {
      name: "omni-api-consent-email-unsubscribe",
      description:
        "Deliver herald.contact.unsubscribed to omni-api to record a marketing_email withdrawal",
      sourcePattern: "omni.herald",
      typePattern: "herald.contact.unsubscribed",
      targetUrl,
      hmacSecret: secret,
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    },
  ];
};

/**
 * Deliver Herald unsubscribes to Mantle, the source of truth for people: an
 * opt-out from a Mantle-backed audience (`audienceSource: "mantle"`) withdraws
 * that person's email consent, so every Mantle-backed audience leaves them out.
 * mantle-api ignores opt-outs from Herald's own audiences.
 *
 * Signed `x-vortex-signature` with MANTLE_HERALD_EVENTS_WEBHOOK_SECRET, which
 * must equal mantle-api's HERALD_EVENTS_WEBHOOK_SECRET. payloadMode "envelope"
 * so mantle-api reads the CloudEvents type and data directly
 */
export const mantleHeraldOptOutSubscription = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) => ({
  name: "mantle-herald-unsubscribe",
  description:
    "Deliver herald.contact.unsubscribed to mantle-api to withdraw a Mantle person's email consent",
  sourcePattern: "omni.herald",
  typePattern: "herald.contact.unsubscribed",
  // only the opt-outs Mantle acts on: its own audiences' people, and a
  // workspace's Keystone newsletter
  condition:
    '(has(event.data.audienceSource) && event.data.audienceSource == "mantle") || (has(event.data.signupIntegration) && event.data.signupIntegration == "keystone")',
  targetUrl: `${apiUrl.replace(/\/+$/, "")}/webhooks/herald-events`,
  hmacSecret: secret,
  signatureHeader: "x-vortex-signature",
  payloadMode: "envelope",
  transform: null,
});

/**
 * Deliver Herald's new subscribers to Mantle on the same webhook as its
 * opt-outs: a contact who confirmed a subscription through a workspace's
 * Keystone newsletter (`signupIntegration: "keystone"`) is added to that
 * workspace's people with email consent, when the workspace turned that on.
 * mantle-api acks every other new contact without effect.
 *
 * Signed `x-vortex-signature` with MANTLE_HERALD_EVENTS_WEBHOOK_SECRET (as for
 * the opt-outs), payloadMode "envelope"
 */
export const mantleHeraldSignupSubscription = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) => ({
  name: "mantle-herald-signups",
  description:
    "Deliver herald.contact.created to mantle-api to add confirmed Keystone newsletter subscribers to a workspace's people",
  sourcePattern: "omni.herald",
  typePattern: "herald.contact.created",
  // only sign-ups through a workspace's Keystone newsletter form reach Mantle
  condition:
    'has(event.data.signupIntegration) && event.data.signupIntegration == "keystone"',
  targetUrl: `${apiUrl.replace(/\/+$/, "")}/webhooks/herald-events`,
  hmacSecret: secret,
  signatureHeader: "x-vortex-signature",
  payloadMode: "envelope",
  transform: null,
});

/**
 * Deliver Herald's removals to Mantle on the same webhook as its opt-outs: when
 * a workspace takes a subscriber off its Keystone newsletter (in Keystone or
 * Herald), the workspace's contacts with that address stop showing email
 * consent, as for an unsubscribe. A removal is not the person's opt-out, so it
 * never goes to the consent ledger.
 *
 * Signed `x-vortex-signature` with MANTLE_HERALD_EVENTS_WEBHOOK_SECRET (as for
 * the opt-outs), payloadMode "envelope"
 */
export const mantleHeraldRemovalSubscription = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) => ({
  name: "mantle-herald-removals",
  description:
    "Deliver herald.contact.removed to mantle-api to withdraw email consent when a workspace removes a Keystone newsletter subscriber",
  sourcePattern: "omni.herald",
  typePattern: "herald.contact.removed",
  // only removals from a workspace's Keystone newsletter reach Mantle
  condition:
    'has(event.data.signupIntegration) && event.data.signupIntegration == "keystone"',
  targetUrl: `${apiUrl.replace(/\/+$/, "")}/webhooks/herald-events`,
  hmacSecret: secret,
  signatureHeader: "x-vortex-signature",
  payloadMode: "envelope",
  transform: null,
});

/**
 * Deliver Keystone site form messages to Mantle: the sender is added to the
 * workspace's people (tagged `website`, without email consent) when the
 * workspace turned that on.
 *
 * The event carries ids only; Mantle reads the sender from Keystone. Signed
 * `x-vortex-signature` with MANTLE_KEYSTONE_EVENTS_WEBHOOK_SECRET, which must
 * equal mantle-api's KEYSTONE_EVENTS_WEBHOOK_SECRET. payloadMode "envelope" so
 * mantle-api reads the CloudEvents type and data directly
 */
export const mantleKeystoneFormSubscription = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) => ({
  name: "mantle-keystone-forms",
  description:
    "Deliver keystone.form.submitted to mantle-api to add a site's form senders to the workspace's people",
  sourcePattern: "omni.keystone",
  typePattern: "keystone.form.submitted",
  // a submission Mantle can read back from Keystone, in a named workspace
  condition:
    'has(event.data.organizationId) && event.data.organizationId != "" && has(event.data.submissionId) && event.data.submissionId != ""',
  targetUrl: `${apiUrl.replace(/\/+$/, "")}/webhooks/keystone-events`,
  hmacSecret: secret,
  signatureHeader: "x-vortex-signature",
  payloadMode: "envelope",
  transform: null,
});

/**
 * Deliver the events Omni's own partner program runs on to Mantle:
 * `gatekeeper.user.referred` records a sign-up through a partner's link,
 * `aether.invoice.paid` credits a referred customer's paid invoice,
 * `aether.invoice.refunded` undoes it and `aether.invoice.disputed` reports a
 * chargeback on it. mantle-api records them in the workspace named by its
 * OMNI_PARTNERS_ORGANIZATION_ID and acks the rest. One subscription per type,
 * since a type pattern is one glob.
 *
 * Signed `x-vortex-signature` with MANTLE_OMNI_PARTNERS_WEBHOOK_SECRET, which
 * must equal mantle-api's OMNI_PARTNERS_WEBHOOK_SECRET. payloadMode
 * "envelope" so mantle-api reads the CloudEvents type, time and data directly.
 * The referral carries a hash of the email, never the address
 */
export const mantleOmniPartnersSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) => {
  const targetUrl = `${apiUrl.replace(/\/+$/, "")}/webhooks/omni-partners`;
  const shared = {
    targetUrl,
    hmacSecret: secret,
    signatureHeader: "x-vortex-signature",
    payloadMode: "envelope",
    transform: null,
  };

  return [
    {
      name: "mantle-omni-partners-referrals",
      description:
        "Deliver gatekeeper.user.referred to mantle-api to record a sign-up through an Omni partner's link",
      sourcePattern: "omni.gatekeeper",
      typePattern: "gatekeeper.user.referred",
      ...shared,
    },
    {
      name: "mantle-omni-partners-invoices-paid",
      description:
        "Deliver aether.invoice.paid to mantle-api to credit an Omni partner for a referred customer's paid invoice",
      sourcePattern: "omni.aether",
      typePattern: "aether.invoice.paid",
      ...shared,
    },
    {
      name: "mantle-omni-partners-invoices-refunded",
      description:
        "Deliver aether.invoice.refunded to mantle-api to reverse an Omni partner's credit for a refunded invoice",
      sourcePattern: "omni.aether",
      typePattern: "aether.invoice.refunded",
      ...shared,
    },
    {
      name: "mantle-omni-partners-invoices-disputed",
      description:
        "Deliver aether.invoice.disputed to mantle-api so an Omni partner earns nothing on a charged-back invoice",
      sourcePattern: "omni.aether",
      typePattern: "aether.invoice.disputed",
      ...shared,
    },
  ];
};

/**
 * What Mantle's Halo partner orders read from a Halo order event: the
 * order, its store and the store's workspace, the code and the money for a
 * confirmed order with, per line, only its product, quantity, total and the
 * code's coverage and share of the discount (so commission is paid on the
 * items the code covers), the running refunded total for a refund, and the
 * dispute's id, Stripe status, disputed amount and open time for a dispute.
 * Also when Halo confirmed, cancelled or refunded the order, which dates the
 * sale: Halo's outbox may deliver an event hours late, and `time` is when
 * Vortex received it.
 * Envelope mode with this transform, so no buyer email or address, and no
 * line title, reaches Mantle. `id` is the event id (stable across retries).
 * Fields the event does not carry are omitted
 */
export const MANTLE_HALO_PARTNERS_TRANSFORM = [
  "{",
  '  "id": id,',
  '  "type": type,',
  '  "time": time,',
  '  "data": {',
  '    "orderId": data.orderId,',
  '    "storeId": data.storeId,',
  '    "organizationId": data.organizationId,',
  '    "discountCode": data.discountCode,',
  '    "currency": data.currency,',
  '    "subtotal": data.subtotal,',
  '    "discountTotal": data.discountTotal,',
  '    "shippingTotal": data.shippingTotal,',
  '    "taxTotal": data.taxTotal,',
  '    "total": data.total,',
  '    "lines": data.lines ? [data.lines.{',
  '      "productId": productId,',
  '      "quantity": quantity,',
  '      "total": total,',
  '      "discountApplied": discountApplied,',
  '      "discountAmount": discountAmount',
  "    }],",
  '    "refundedAmount": data.refundedAmount,',
  '    "full": data.full,',
  '    "disputeId": data.disputeId,',
  '    "status": data.status,',
  '    "amountDisputed": data.amountDisputed,',
  '    "disputedAt": data.disputedAt,',
  '    "confirmedAt": data.confirmedAt,',
  '    "cancelledAt": data.cancelledAt,',
  '    "refundedAt": data.refundedAt',
  "  }",
  "}",
].join("\n");

/**
 * Deliver Halo order outcomes to Mantle, for partner programs that sell on
 * Halo: `halo.order.confirmed` (only an order with a discount code) credits
 * the partner whose code it used, `halo.order.cancelled` and
 * `halo.payment.refunded` undo it, and `halo.payment.disputed` reports a
 * chargeback on it. mantle-api records each in the program
 * naming the order's Halo store in the store's own workspace and acks the
 * rest. One subscription per type, since a type pattern is one glob.
 *
 * Signed `x-vortex-signature` with MANTLE_HALO_PARTNERS_WEBHOOK_SECRET,
 * which must equal mantle-api's HALO_PARTNERS_WEBHOOK_SECRET. Envelope mode
 * with {@link MANTLE_HALO_PARTNERS_TRANSFORM}, so mantle-api reads the
 * CloudEvents type, time and data directly and gets no buyer details
 */
export const mantleHaloPartnersSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) => {
  const shared = {
    sourcePattern: "omni.halo",
    targetUrl: `${apiUrl.replace(/\/+$/, "")}/webhooks/halo-partners`,
    hmacSecret: secret,
    signatureHeader: "x-vortex-signature",
    payloadMode: "envelope",
    transform: MANTLE_HALO_PARTNERS_TRANSFORM,
  };

  return [
    {
      name: "mantle-halo-partners-orders-confirmed",
      description:
        "Deliver halo.order.confirmed with a discount code to mantle-api to credit the partner whose code the order used",
      typePattern: "halo.order.confirmed",
      condition:
        "has(event.data.discountCode) && event.data.discountCode != null",
      ...shared,
    },
    {
      name: "mantle-halo-partners-orders-cancelled",
      description:
        "Deliver halo.order.cancelled to mantle-api to reverse a partner's credit for a cancelled order",
      typePattern: "halo.order.cancelled",
      ...shared,
    },
    {
      name: "mantle-halo-partners-payments-refunded",
      description:
        "Deliver halo.payment.refunded to mantle-api to reverse or review a partner's credit for a refunded order",
      typePattern: "halo.payment.refunded",
      ...shared,
    },
    {
      name: "mantle-halo-partners-payments-disputed",
      description:
        "Deliver halo.payment.disputed to mantle-api so a partner earns nothing on a charged-back order",
      typePattern: "halo.payment.disputed",
      ...shared,
    },
  ];
};

/**
 * Deliver Signet's document outcomes to Mantle, which records a partner's
 * onboarding (the partner agreement and a W-9 in one signing request, which
 * the owner countersigns after the partner):
 * `signet.signature.completed` records that the partner signed, so it waits
 * for the countersignature, `signet.document.completed` records the agreement
 * signed and the W-9 on file, `signet.document.voided` reopens an unsigned
 * request. mantle-api acks documents no partner holds. One subscription per
 * type, since a type pattern is one glob and `signet.document.*` would
 * deliver every other document event too.
 *
 * Signed `x-vortex-signature` with MANTLE_SIGNET_WEBHOOK_SECRET, which must
 * equal mantle-api's SIGNET_EVENTS_WEBHOOK_SECRET. payloadMode "envelope" so
 * mantle-api reads the CloudEvents type, time and data directly. Signet events
 * never carry form values
 */
export const mantleSignetDocumentsSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) => {
  const targetUrl = `${apiUrl.replace(/\/+$/, "")}/webhooks/signet`;

  return [
    {
      name: "mantle-signet-signatures-completed",
      description:
        "Deliver signet.signature.completed to mantle-api to record that a partner signed their onboarding, waiting for the countersignature",
      sourcePattern: "omni.signet",
      typePattern: "signet.signature.completed",
      targetUrl,
      hmacSecret: secret,
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    },
    {
      name: "mantle-signet-documents-completed",
      description:
        "Deliver signet.document.completed to mantle-api to record a partner's signed agreement and W-9",
      sourcePattern: "omni.signet",
      typePattern: "signet.document.completed",
      targetUrl,
      hmacSecret: secret,
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    },
    {
      name: "mantle-signet-documents-voided",
      description:
        "Deliver signet.document.voided to mantle-api to reopen a partner's unsigned onboarding",
      sourcePattern: "omni.signet",
      typePattern: "signet.document.voided",
      targetUrl,
      hmacSecret: secret,
      signatureHeader: "x-vortex-signature",
      payloadMode: "envelope",
      transform: null,
    },
  ];
};

/**
 * JSONata transform: Aether entitlement CloudEvent envelope to the flat billing
 * webhook shape the entitlement receivers (Bifrost's /webhooks/billing,
 * Trellis's, Arbor's, Runa's, Backfeed's and Vortex's /webhooks/entitlements,
 * Synapse's /webhooks/billing) dispatch on. Envelope mode so the
 * `eventType` (`entitlement.updated` / `entitlement.deleted`) derives from the
 * CloudEvent type; the event data carries no organization id, only the billing
 * account and the app, so the receiver filters on `productId`
 */
export const AETHER_ENTITLEMENT_TRANSFORM = [
  "{",
  '  "eventType": $substringAfter(type, "aether."),',
  '  "entityType": "billingAccount",',
  '  "entityId": data.billingAccountId,',
  '  "productId": data.appId,',
  '  "featureKey": data.featureKey,',
  '  "value": data.value,',
  '  "version": data.version,',
  '  "timestamp": time,',
  '  "billingAccountId": data.billingAccountId',
  "}",
].join("\n");

/**
 * JSONata transform: Gatekeeper organization.deleted envelope to the flat shape
 * Bifrost's, Arbor's, Runa's, Backfeed's and Synapse's /webhooks/idp dispatch
 * on (`eventType`, `organizationId`). `deletedAt` is the event time: Gatekeeper's event carries
 * none, and Arbor stamps it on the deleted workspace, failing a delivery
 * without one
 */
export const ORG_DELETED_TRANSFORM = [
  "{",
  '  "eventType": "organization.deleted",',
  '  "organizationId": data.organizationId,',
  '  "deletedAt": time,',
  '  "timestamp": time',
  "}",
].join("\n");

/**
 * Deliver plan changes and workspace and account deletions to Bifrost. Aether
 * `aether.entitlement.*` goes to /webhooks/billing (signed `x-billing-signature`
 * with Bifrost's BILLING_WEBHOOK_SECRET) so a plan change drops the cached plan
 * limits. Gatekeeper `gatekeeper.organization.deleted` and
 * `gatekeeper.user.deleted` go to /webhooks/idp (signed `x-idp-signature` with
 * Bifrost's AUTH_WEBHOOK_SECRET): a deleted workspace's connectors, targets,
 * ingest keys and metrics are removed, and a deleted account is recorded as
 * deleted, its applicant details are cleared, its pending applications closed,
 * its workspace memberships removed and its policy notice recipients
 * forgotten. A subscription whose secret is unset is left out
 */
export const bifrostSubscriptions = ({
  apiUrl,
  billingSecret,
  idpSecret,
}: {
  apiUrl: string;
  billingSecret?: string;
  idpSecret?: string;
}) => [
  ...(billingSecret
    ? [
        {
          name: "bifrost-entitlements",
          description:
            "Deliver aether.entitlement.* to Bifrost to refresh workspace plan limits",
          sourcePattern: "omni.aether",
          typePattern: "aether.entitlement.*",
          targetUrl: `${apiUrl}/webhooks/billing`,
          hmacSecret: billingSecret,
          signatureHeader: "x-billing-signature",
          payloadMode: "envelope",
          transform: AETHER_ENTITLEMENT_TRANSFORM,
        },
      ]
    : []),
  ...(idpSecret
    ? [
        {
          name: "bifrost-idp-org-deleted",
          description:
            "Deliver gatekeeper.organization.deleted to Bifrost to remove the workspace's data",
          sourcePattern: "omni.gatekeeper",
          typePattern: "gatekeeper.organization.deleted",
          targetUrl: `${apiUrl}/webhooks/idp`,
          hmacSecret: idpSecret,
          signatureHeader: "x-idp-signature",
          payloadMode: "envelope",
          transform: ORG_DELETED_TRANSFORM,
        },
        {
          name: "bifrost-idp-user-deleted",
          description:
            "Deliver gatekeeper.user.deleted to Bifrost to record the account as deleted, clear its applicant details and close its pending applications, remove its workspace memberships, and forget it as a policy notice recipient",
          sourcePattern: "omni.gatekeeper",
          typePattern: "gatekeeper.user.deleted",
          targetUrl: `${apiUrl}/webhooks/idp`,
          hmacSecret: idpSecret,
          signatureHeader: "x-idp-signature",
          payloadMode: "envelope",
          transform: IDP_EVENT_TRANSFORM,
        },
      ]
    : []),
];

/**
 * Deliver plan changes to Trellis. Aether `aether.entitlement.*` goes to
 * /webhooks/entitlements, signed `x-billing-signature` with Trellis's
 * BILLING_WEBHOOK_SECRET, so a plan change drops the cached vault limits.
 * Replaces the hand-registered row of the same name (updated in place), whose
 * secret was never Trellis's own
 */
export const trellisSubscriptions = ({
  apiUrl,
  billingSecret,
}: {
  apiUrl: string;
  billingSecret: string;
}) => [
  {
    name: "trellis-entitlements",
    description:
      "Deliver aether.entitlement.* to Trellis to refresh vault plan limits",
    sourcePattern: "omni.aether",
    typePattern: "aether.entitlement.*",
    targetUrl: `${apiUrl}/webhooks/entitlements`,
    hmacSecret: billingSecret,
    signatureHeader: "x-billing-signature",
    payloadMode: "envelope",
    transform: AETHER_ENTITLEMENT_TRANSFORM,
  },
];

/**
 * Deliver Heimdall's report resolutions for Blink to blink-api's
 * /webhooks/heimdall, which takes reported content down or restores it.
 * Heimdall serves every product, so the condition admits only Blink's reports
 * and Blink never receives another product's resolutions. Event data is
 * `{ reportId, product, targetType, targetId, targetUrl, action }`, where
 * `action` is `take_down`, `restore`, or `dismiss`.
 *
 * Signed `x-vortex-signature` with BLINK_HEIMDALL_WEBHOOK_SECRET, which must
 * equal the secret blink-api verifies these deliveries with. payloadMode
 * "envelope" so blink-api reads the CloudEvents type and data directly
 */
export const blinkHeimdallSubscription = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) => ({
  name: "blink-heimdall-reports",
  description:
    "Deliver heimdall.report.resolved for Blink to blink-api to apply takedowns and restores",
  sourcePattern: "omni.heimdall",
  typePattern: "heimdall.report.resolved",
  condition: 'event.data.product == "blink"',
  targetUrl: `${apiUrl.replace(/\/+$/, "")}/webhooks/heimdall`,
  hmacSecret: secret,
  signatureHeader: "x-vortex-signature",
  payloadMode: "envelope",
  transform: null,
});

/**
 * Deliver Heimdall's case take downs for Blink to the same blink-api
 * /webhooks/heimdall, which takes the page down. A review case's `product` is
 * the filter that raised it (e.g. "say-less"); the product the content came
 * from is its `sourceProduct`, so the condition admits only take downs of
 * Blink content. Event data is `{ caseId, product, sourceProduct, resolution,
 * action, subject }`, where `subject` is `{ type, id, url }`. Every other
 * resolution (action "none") stays in Heimdall.
 *
 * Signed with the same BLINK_HEIMDALL_WEBHOOK_SECRET as report resolutions,
 * since both arrive on the one webhook
 */
export const blinkHeimdallCaseSubscription = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) => ({
  name: "blink-heimdall-case-takedowns",
  description:
    "Deliver heimdall.case.resolved take downs of Blink content to blink-api",
  sourcePattern: "omni.heimdall",
  typePattern: "heimdall.case.resolved",
  condition:
    'event.data.sourceProduct == "blink" && event.data.action == "take_down"',
  targetUrl: `${apiUrl.replace(/\/+$/, "")}/webhooks/heimdall`,
  hmacSecret: secret,
  signatureHeader: "x-vortex-signature",
  payloadMode: "envelope",
  transform: null,
});

/**
 * Deliver closed-beta decisions for Aspen to aspen-api /webhooks/vortex, which
 * grants or refuses the applicant access. Bifrost reviews every product's
 * applications, so the condition admits only Aspen's and it never receives
 * another product's applicants.
 *
 * Signed `x-vortex-signature` with ASPEN_DECISION_WEBHOOK_SECRET, which must
 * equal aspen-api's VORTEX_WEBHOOK_SECRET. payloadMode "envelope" so aspen-api
 * reads the CloudEvents type
 */
export const aspenDecisionSubscription = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) => ({
  name: "aspen-application-decisions",
  description:
    "Deliver bifrost.application.decided for Aspen to aspen-api to apply closed-beta decisions",
  sourcePattern: "omni.bifrost",
  typePattern: "bifrost.application.decided",
  condition: 'event.data.product == "aspen"',
  targetUrl: `${apiUrl.replace(/\/+$/, "")}/webhooks/vortex`,
  hmacSecret: secret,
  signatureHeader: "x-vortex-signature",
  payloadMode: "envelope",
  transform: null,
});

/** A receiver of Aether entitlement events whose row was registered by hand */
export interface EntitlementReceiver {
  /** Subscription name, the key its row is updated by */
  name: string;
  /** Product named in the row's description */
  product: string;
  /** Webhook path on the product's API */
  path: string;
  /** Public API URL; unset keeps the row's current target */
  apiUrl?: string;
  /** The receiver's BILLING_WEBHOOK_SECRET; unset keeps the row's secret */
  secret?: string;
}

/**
 * Entitlement receivers whose `<product>-entitlements` rows were registered by
 * hand (scripts/seedSubscriptions.ts) in data mode, where the transform's
 * `"eventType": type` reads a field the bare event data lacks, so every
 * delivery reached each receiver's unhandled branch. The boot seed now keeps
 * them in envelope mode. Rows are updated in place by name (ids, and so
 * delivery history, stay attached), and each row keeps its own secret and
 * target unless the environment provides one: the secrets were issued per
 * receiver and are never rotated here
 */
export const entitlementReceivers = (): EntitlementReceiver[] => [
  {
    name: "arbor-entitlements",
    product: "Arbor",
    path: "/webhooks/entitlements",
    apiUrl: ARBOR_API_URL,
    secret: ARBOR_BILLING_WEBHOOK_SECRET,
  },
  {
    name: "runa-entitlements",
    product: "Runa",
    path: "/webhooks/entitlements",
    apiUrl: RUNA_API_URL,
    secret: RUNA_BILLING_WEBHOOK_SECRET,
  },
  {
    name: "backfeed-entitlements",
    product: "Backfeed",
    path: "/webhooks/entitlements",
    apiUrl: BACKFEED_API_URL,
    secret: BACKFEED_BILLING_WEBHOOK_SECRET,
  },
  {
    name: "synapse-entitlements",
    product: "Synapse",
    path: "/webhooks/billing",
    apiUrl: SYNAPSE_API_URL,
    secret: SYNAPSE_BILLING_WEBHOOK_SECRET,
  },
  {
    name: "vortex-entitlements",
    product: "Vortex",
    path: "/webhooks/entitlements",
    apiUrl: VORTEX_PUBLIC_URL,
    secret: VORTEX_BILLING_WEBHOOK_SECRET,
  },
];

/**
 * The fields the seed sets on an entitlement receiver's row: always the
 * envelope format, the target and secret only when the environment provides
 * them
 */
export const entitlementSubscription = ({
  name,
  product,
  path,
  apiUrl,
  secret,
}: EntitlementReceiver) => ({
  name,
  description: `Deliver aether.entitlement.* to ${product} to refresh its cached plan limits`,
  sourcePattern: "omni.aether",
  typePattern: "aether.entitlement.*",
  signatureHeader: "x-billing-signature",
  payloadMode: "envelope",
  transform: AETHER_ENTITLEMENT_TRANSFORM,
  ...(apiUrl ? { targetUrl: `${apiUrl.replace(/\/+$/, "")}${path}` } : {}),
  ...(secret ? { hmacSecret: secret } : {}),
});

/**
 * Keep the entitlement receivers' rows in envelope mode: update each existing
 * row in place, create a missing one only when its target and secret are both
 * configured, and skip it otherwise.
 * @param db - Database client.
 * @param organizationId - Platform organization that owns the rows.
 * @param receivers - Receivers to manage.
 * @returns How many rows were updated and created, and the names skipped.
 */
export async function seedEntitlementSubscriptions(
  // biome-ignore lint/suspicious/noExplicitAny: shared db client type, matches sibling seeds
  db: any,
  organizationId: string,
  receivers: EntitlementReceiver[] = entitlementReceivers(),
) {
  let updated = 0;
  let created = 0;
  const skipped: string[] = [];

  for (const receiver of receivers) {
    const { name, targetUrl, hmacSecret, ...format } =
      entitlementSubscription(receiver);

    const existing = await db.query.eventSubscriptionTable.findFirst({
      where: and(
        eq(eventSubscriptionTable.name, name),
        eq(eventSubscriptionTable.organizationId, organizationId),
      ),
      columns: { id: true },
    });

    if (existing) {
      await db
        .update(eventSubscriptionTable)
        .set({
          ...format,
          ...(targetUrl ? targetColumns(targetUrl) : {}),
          ...(hmacSecret ? { hmacSecret } : {}),
          enabled: true,
        })
        .where(eq(eventSubscriptionTable.id, existing.id));
      updated++;
    } else if (targetUrl && hmacSecret) {
      await db.insert(eventSubscriptionTable).values({
        name,
        ...format,
        ...targetColumns(targetUrl),
        hmacSecret,
        organizationId,
        enabled: true,
      });
      created++;
    } else {
      skipped.push(name);
    }
  }

  if (skipped.length > 0)
    console.warn(
      `${skipped.join(", ")} not registered and its API URL / billing webhook secret not set, plan delivery to it disabled`,
    );

  return { updated, created, skipped };
}

/**
 * JSONata transform: a Gatekeeper identity event envelope to the flat shape
 * the `/webhooks/idp` receivers dispatch on. `eventType` drops the
 * `gatekeeper.` prefix (`organization.created`, `organization.updated`,
 * `organization.deleted`, `member.removed`, `user.deleted`);
 * `organizationType` (`personal` or `team`) is carried by
 * `organization.created` and `organization.updated`. `timestamp` is when the
 * change happened: a `member.removed`'s `removedAt` (when Gatekeeper confirmed
 * the membership ended; a retried delivery is sent later than that), else the
 * event time. Fields the event does not carry are omitted
 */
export const IDP_EVENT_TRANSFORM = [
  "{",
  '  "eventType": $substringAfter(type, "gatekeeper."),',
  '  "organizationId": data.organizationId,',
  '  "organizationType": data.organizationType,',
  '  "userId": data.userId,',
  '  "timestamp": $exists(data.removedAt) ? data.removedAt : time',
  "}",
].join("\n");

/**
 * JSONata transform: a Gatekeeper membership event envelope
 * (`gatekeeper.member.added`, `.removed`, `.role_changed`) to the flat shape
 * the `/webhooks/idp` receivers dispatch on. Unlike {@link IDP_EVENT_TRANSFORM}
 * it carries the roles the event names: `role` on an addition, `oldRole` and
 * `newRole` on a role change. `timestamp` is when the change happened (a
 * `member.removed`'s `removedAt`, else the event time), which a receiver that
 * orders membership events (Vortex's own) compares with its copy. Fields the
 * event does not carry are omitted
 */
export const MEMBER_EVENT_TRANSFORM = [
  "{",
  '  "eventType": $substringAfter(type, "gatekeeper."),',
  '  "organizationId": data.organizationId,',
  '  "userId": data.userId,',
  '  "role": data.role,',
  '  "oldRole": data.oldRole,',
  '  "newRole": data.newRole,',
  '  "timestamp": $exists(data.removedAt) ? data.removedAt : time',
  "}",
].join("\n");

/**
 * JSONata transform: `gatekeeper.organization.updated` to the flat shape a
 * receiver that mirrors workspace identity dispatches on. Unlike
 * {@link IDP_EVENT_TRANSFORM} it carries the identity itself (name, slug,
 * logo, banner). A field the event does not carry is omitted, so the receiver
 * leaves its copy untouched, while an explicit null (a removed logo or banner)
 * comes through as null and clears it
 */
export const ORG_IDENTITY_TRANSFORM = [
  "{",
  '  "eventType": "organization.updated",',
  '  "organizationId": data.organizationId,',
  '  "name": data.name,',
  '  "slug": data.slug,',
  '  "logo": data.logo,',
  '  "banner": data.banner,',
  '  "organizationType": data.organizationType,',
  '  "timestamp": time',
  "}",
].join("\n");

/**
 * Crystal mirrors each workspace's name, slug, avatar, and banner for its
 * public creator pages, so it gets the identity fields, not just the
 * envelope. This replaces the hand-registered `crystal-idp-org-updated` from
 * scripts/seedSubscriptions.ts (same name, so the boot seed updates that row
 * in place), whose transform predated banners and dropped them
 */
export const crystalOrgUpdatedSubscription = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) => ({
  name: "crystal-idp-org-updated",
  description:
    "Deliver gatekeeper.organization.updated to crystal to mirror the workspace's name, slug, avatar, and banner on creator pages",
  sourcePattern: "omni.gatekeeper",
  typePattern: "gatekeeper.organization.updated",
  targetUrl: `${apiUrl.replace(/\/+$/, "")}/webhooks/idp`,
  hmacSecret: secret,
  signatureHeader: "x-idp-signature",
  payloadMode: "envelope",
  transform: ORG_IDENTITY_TRANSFORM,
});

/**
 * Deliver Gatekeeper identity events to a product's `/webhooks/idp`, one
 * subscription per event type, signed `x-idp-signature` with the product's
 * secret. An event may keep a hand-registered row's `name` (so that row is
 * updated in place) and swap {@link IDP_EVENT_TRANSFORM} for a `transform` its
 * receiver needs
 */
const idpSubscriptions = ({
  product,
  apiUrl,
  secret,
  events,
}: {
  product: string;
  apiUrl: string;
  secret: string;
  events: {
    type: string;
    purpose: string;
    name?: string;
    transform?: string;
  }[];
}) =>
  events.map(({ type, purpose, name, transform }) => ({
    name:
      name ??
      `${product}-idp-${type.replace(/^gatekeeper\./, "").replace(/\./g, "-")}`,
    description: `Deliver ${type} to ${product} to ${purpose}`,
    sourcePattern: "omni.gatekeeper",
    typePattern: type,
    targetUrl: `${apiUrl}/webhooks/idp`,
    hmacSecret: secret,
    signatureHeader: "x-idp-signature",
    payloadMode: "envelope",
    transform: transform ?? IDP_EVENT_TRANSFORM,
  }));

/**
 * Keystone: a deleted workspace's sites and data are deleted, and form
 * submission emails stop when the member they go to leaves the workspace or
 * deletes their account. The secret is keystone-api's AUTH_WEBHOOK_SECRET
 */
export const keystoneSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) =>
  idpSubscriptions({
    product: "keystone",
    apiUrl,
    secret,
    events: [
      {
        type: "gatekeeper.organization.deleted",
        purpose: "delete the workspace's sites and data",
      },
      {
        type: "gatekeeper.member.removed",
        purpose: "stop form emails to a member who left",
      },
      {
        type: "gatekeeper.user.deleted",
        purpose: "stop form emails to a deleted account",
      },
    ],
  });

/**
 * Arbor: a deleted workspace is marked deleted, a member who leaves a
 * workspace loses access to its private repositories at once rather than at
 * their next sign-in, and a deleted account's Arbor user is deleted. The
 * workspace and account deletions keep the names scripts/seedSubscriptions.ts
 * registered by hand, so the boot seed updates those rows in place (ids and
 * delivery history stay attached). Workspace deletion uses
 * {@link ORG_DELETED_TRANSFORM}, since arbor-api needs its `deletedAt`. The
 * secret is arbor-api's IDP_WEBHOOK_SECRET
 */
export const arborSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) =>
  idpSubscriptions({
    product: "arbor",
    apiUrl: apiUrl.replace(/\/+$/, ""),
    secret,
    events: [
      {
        type: "gatekeeper.organization.deleted",
        name: "arbor-idp-org-deleted",
        transform: ORG_DELETED_TRANSFORM,
        purpose: "mark the workspace deleted",
      },
      {
        type: "gatekeeper.member.removed",
        purpose:
          "drop a departed member's access to the workspace's repositories",
      },
      {
        type: "gatekeeper.user.deleted",
        purpose: "delete the account's Arbor user",
      },
    ],
  });

/**
 * Blink: a deleted workspace's profiles are deleted (their links and QR codes
 * go with them). A deleted account deletes no pages: blink-api detaches every
 * page the account made, moves it to a neutral address and retargets Blink
 * links to it, then deletes the account's QR codes and Blink user. The secret
 * is blink-api's IDP_WEBHOOK_SECRET
 */
export const blinkSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) =>
  idpSubscriptions({
    product: "blink",
    apiUrl: apiUrl.replace(/\/+$/, ""),
    secret,
    events: [
      {
        type: "gatekeeper.organization.deleted",
        purpose: "delete the workspace's profiles",
      },
      {
        type: "gatekeeper.user.deleted",
        purpose:
          "keep the pages the account made with their workspaces, moved to a neutral address with links to them retargeted, and delete its QR codes and user",
      },
    ],
  });

/**
 * Gaia: a deleted workspace is soft-deleted, and a deleted account's Gaia
 * user is deleted. Workspace deletion
 * uses {@link ORG_DELETED_TRANSFORM}, since gaia-api stamps its `deletedAt` on
 * the workspace. Its member events are not delivered: they only check plan
 * limits after the change already happened in Gatekeeper. The secret is
 * gaia-api's AUTH_WEBHOOK_SECRET
 */
export const gaiaSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) =>
  idpSubscriptions({
    product: "gaia",
    apiUrl: apiUrl.replace(/\/+$/, ""),
    secret,
    events: [
      {
        type: "gatekeeper.organization.deleted",
        transform: ORG_DELETED_TRANSFORM,
        purpose: "soft-delete the workspace",
      },
      {
        type: "gatekeeper.user.deleted",
        purpose: "delete the account's Gaia user",
      },
    ],
  });

/**
 * Vortex itself: its copy of a member's workspace membership, and their
 * per-workflow grants there, follow Gatekeeper's removals and role changes as
 * they happen rather than at the member's next sign-in, a deleted workspace's
 * data (a deleted account's personal workspace included) is deleted, and a
 * deleted account's Vortex user is deleted. Delivered to Vortex's own `/webhooks/idp` (at VORTEX_PUBLIC_URL), signed with the
 * IDP_WEBHOOK_SECRET that receiver verifies. Its membership handlers apply each
 * event only when it is newer than the membership they hold, so a late or
 * redelivered event cannot undo a later change
 */
export const vortexSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) =>
  idpSubscriptions({
    product: "vortex",
    apiUrl: apiUrl.replace(/\/+$/, ""),
    secret,
    events: [
      {
        type: "gatekeeper.member.removed",
        transform: MEMBER_EVENT_TRANSFORM,
        purpose:
          "drop the departed member's mirrored membership and workflow grants",
      },
      {
        type: "gatekeeper.member.role_changed",
        name: "vortex-idp-member-role-changed",
        transform: MEMBER_EVENT_TRANSFORM,
        purpose: "keep the member's mirrored role current",
      },
      {
        type: "gatekeeper.organization.deleted",
        transform: ORG_DELETED_TRANSFORM,
        purpose: "delete the workspace's workflows, integrations, and events",
      },
      {
        type: "gatekeeper.user.deleted",
        purpose: "delete the account's Vortex user",
      },
    ],
  });

/**
 * Runa: every membership change in a workspace, as it happens. A member who
 * joins counts against the workspace's member limit and a promotion against
 * its admin limit, and a member who leaves loses the API tokens they created
 * there; each also clears the member's cached permissions. One subscription
 * for all of `gatekeeper.member.*`, under the name scripts/seedSubscriptions.ts
 * registered by hand, so the boot seed updates that row in place (id and
 * delivery history stay attached) and its `timestamp` becomes the event time
 * rather than the delivery time. The secret is runa-api's IDP_WEBHOOK_SECRET
 */
export const runaSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) =>
  idpSubscriptions({
    product: "runa",
    apiUrl: apiUrl.replace(/\/+$/, ""),
    secret,
    events: [
      {
        type: "gatekeeper.member.*",
        name: "runa-idp-member-events",
        transform: MEMBER_EVENT_TRANSFORM,
        purpose:
          "apply its member and admin limits, refresh the member's permissions, and revoke a departed member's API tokens",
      },
    ],
  });

/**
 * Keystone: a site's blog posts are entries in its workspace's Halo store,
 * which members can also change in Halo. An entry change marks the site's live
 * blog behind until it is published again, and a deleted content type a site's
 * blog used, or a deleted store it was kept in (Halo sends no content type
 * event for a deleted store's types), turns that blog off. Keystone ignores entries of content types
 * that are no site's blog. payloadMode "envelope" so Keystone reads the
 * CloudEvents type/source/time/data directly. The secret is keystone-api's
 * AUTH_WEBHOOK_SECRET, the same one its identity deliveries use
 */
export const keystoneHaloSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) =>
  [
    {
      name: "keystone-halo-entries",
      description:
        "Deliver halo.entry.* to Keystone to mark a site's live blog behind",
      typePattern: "halo.entry.*",
    },
    {
      name: "keystone-halo-content-type-deleted",
      description:
        "Deliver halo.content_type.deleted to Keystone to turn off a blog whose posts are gone",
      typePattern: "halo.content_type.deleted",
    },
    {
      name: "keystone-halo-store-deleted",
      description:
        "Deliver halo.store.deleted to Keystone to turn off the blogs a deleted store held",
      typePattern: "halo.store.deleted",
    },
  ].map((subscription) => ({
    ...subscription,
    sourcePattern: "omni.halo",
    targetUrl: `${apiUrl}/webhooks/halo`,
    hmacSecret: secret,
    signatureHeader: "x-vortex-signature",
    payloadMode: "envelope",
    transform: null,
  }));

/**
 * Herald: a workspace's Team audience follows its members, so a member who
 * joins is added and one who leaves is removed straight away (Herald also
 * re-syncs hourly as a backstop). The Omni marketing audience follows each
 * account: an email change moves the person's contact to the new address and
 * a deleted account's contact is removed. The secret is herald-api's
 * IDP_WEBHOOK_SECRET, the same one its workspace-deletion delivery uses
 */
export const heraldMemberSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) =>
  idpSubscriptions({
    product: "herald",
    apiUrl: apiUrl.replace(/\/+$/, ""),
    secret,
    events: [
      {
        type: "gatekeeper.member.added",
        purpose: "add a new member to the workspace's Team audience",
      },
      {
        type: "gatekeeper.member.removed",
        purpose: "remove a departed member from the workspace's Team audience",
      },
      {
        type: "gatekeeper.user.updated",
        purpose: "move the account's Omni marketing contact to its new email",
      },
      {
        type: "gatekeeper.user.deleted",
        purpose: "remove the deleted account's Omni marketing contact",
      },
    ],
  });

/**
 * Aether: a new workspace gets its free billing account (personal workspaces
 * an individual account, team workspaces a team account), a personal workspace
 * that becomes a team has its billing account relabeled as team, and a deleted
 * account's or workspace's saved cards are removed from Stripe (only the card
 * verification record stays). The secret is aether-api's IDP_WEBHOOK_SECRET
 */
export const aetherSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) =>
  idpSubscriptions({
    product: "aether",
    apiUrl,
    secret,
    events: [
      {
        type: "gatekeeper.organization.created",
        purpose: "provision the new workspace's free billing account",
      },
      {
        type: "gatekeeper.user.deleted",
        purpose: "remove the deleted account's saved cards from Stripe",
      },
      {
        type: "gatekeeper.organization.deleted",
        purpose: "remove the deleted workspace's saved cards from Stripe",
      },
      {
        type: "gatekeeper.organization.updated",
        purpose:
          "relabel a personal workspace's billing account as team when it becomes a team",
      },
    ],
  });

/**
 * Fractal: a deleted workspace's projects are deleted (services sleep, then
 * the operator purges them), and so are its API tokens. A deleted account's
 * API tokens are deleted in every workspace (Gatekeeper sends no
 * `member.removed` for a deleted workspace or account). A member who leaves a workspace has the API
 * tokens they made for it revoked, and a member whose role changes has the
 * workspace's admin rights taken off their tokens unless they still own or
 * administer it (fractal-api re-reads the role from Gatekeeper, so the event
 * only needs to say who and when). A renamed workspace's projects move to its
 * new handle, so that delivery carries the identity ({@link
 * ORG_IDENTITY_TRANSFORM}). The secret is fractal-api's IDP_WEBHOOK_SECRET
 */
export const fractalSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) =>
  idpSubscriptions({
    product: "fractal",
    apiUrl,
    secret,
    events: [
      {
        type: "gatekeeper.organization.deleted",
        purpose: "delete the workspace's projects and API tokens",
      },
      {
        type: "gatekeeper.member.removed",
        purpose: "revoke the API tokens the departed member made for it",
      },
      {
        type: "gatekeeper.user.deleted",
        purpose: "delete every API token the account made",
      },
      {
        type: "gatekeeper.member.role_changed",
        name: "fractal-idp-member-role-changed",
        purpose:
          "take the workspace's admin rights off the member's API tokens unless they still hold them",
      },
      {
        type: "gatekeeper.organization.updated",
        purpose: "move the workspace's projects to its new handle",
        transform: ORG_IDENTITY_TRANSFORM,
      },
    ],
  });

/**
 * Eyrie: a deleted account's circle memberships, locations, and SOS alerts are
 * deleted, and a circle it solely owned passes to an admin or is deleted.
 * Eyrie keeps nothing per workspace, so it gets account deletions only. The
 * secret is eyrie-api's AUTH_WEBHOOK_SECRET
 */
export const eyrieSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) =>
  idpSubscriptions({
    product: "eyrie",
    apiUrl: apiUrl.replace(/\/+$/, ""),
    secret,
    events: [
      {
        type: "gatekeeper.user.deleted",
        purpose:
          "delete the account's circle memberships, locations, and SOS alerts",
      },
    ],
  });

/**
 * Moment: a deleted account's profile, posts, comments, memories, and unused
 * uploads are deleted, with the tribes nobody else is in. Moment keeps nothing
 * per workspace, so it gets account deletions only. The secret is moment-api's
 * AUTH_WEBHOOK_SECRET
 */
export const momentSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) =>
  idpSubscriptions({
    product: "moment",
    apiUrl: apiUrl.replace(/\/+$/, ""),
    secret,
    events: [
      {
        type: "gatekeeper.user.deleted",
        purpose: "delete the account's profile, posts, memories, and uploads",
      },
    ],
  });

/**
 * Beacon: a deleted account's chat history, memories, and settings are deleted
 * by the gateway, whose webhooks live under `/api`, and the memories and
 * settings beacon-api keeps for it (synced memories) by beacon-api when
 * `apiUrl` is given. Both sign with the gateway's IDP_WEBHOOK_SECRET, which
 * beacon-api reads too
 */
export const beaconSubscriptions = ({
  gatewayUrl,
  apiUrl,
  secret,
}: {
  gatewayUrl: string;
  apiUrl?: string;
  secret: string;
}) => [
  ...idpSubscriptions({
    product: "beacon",
    apiUrl: `${gatewayUrl.replace(/\/+$/, "")}/api`,
    secret,
    events: [
      {
        type: "gatekeeper.user.deleted",
        purpose: "delete the account's chat history, memories, and settings",
      },
    ],
  }),
  ...(apiUrl
    ? idpSubscriptions({
        product: "beacon-api",
        apiUrl: apiUrl.replace(/\/+$/, ""),
        secret,
        events: [
          {
            type: "gatekeeper.user.deleted",
            purpose: "delete the account's synced memories and settings",
          },
        ],
      })
    : []),
];

/**
 * Products whose `/webhooks/idp` deletes what they keep for a deleted
 * workspace, each receiving `gatekeeper.organization.deleted`. A product that
 * also acts on a deleted account (`accountPurpose`) receives
 * `gatekeeper.user.deleted` too, so, for example, a deleted account's
 * subscriptions are canceled rather than left charging. A product that acts
 * on a member leaving a workspace (`memberPurpose`) receives
 * `gatekeeper.member.removed`. A product that files nothing under a workspace
 * (Resonance, Grove, Mastic, Nano) still receives
 * `gatekeeper.organization.deleted`, which it acknowledges (Grove, Mastic and
 * Nano drop their cached workspace lookup), so its receiver is ready if it
 * ever keeps workspace data. Facet acknowledges it too. `secret` must
 * equal the product's own identity webhook secret (`receiverSecret`); a
 * product whose URL or secret is unset is left out
 */
export const workspaceDeletionReceivers = () => [
  {
    product: "herald",
    apiUrl: HERALD_API_URL,
    secret: HERALD_IDP_WEBHOOK_SECRET,
    receiverSecret: "IDP_WEBHOOK_SECRET",
    purpose:
      "delete the workspace's tenant, domains, keys, contacts, messages, and suppression list",
  },
  {
    product: "signet",
    apiUrl: SIGNET_API_URL,
    secret: SIGNET_IDP_WEBHOOK_SECRET,
    receiverSecret: "IDP_WEBHOOK_SECRET",
    purpose: "delete the workspace's documents and API keys",
    memberPurpose:
      "revoke the API keys a removed member issued for the workspace",
    accountPurpose: "revoke every API key the deleted account issued",
  },
  {
    product: "myfi",
    apiUrl: MYFI_API_URL,
    secret: MYFI_IDP_WEBHOOK_SECRET,
    receiverSecret: "IDP_WEBHOOK_SECRET",
    purpose: "delete the workspace's books and revoke their connections",
  },
  {
    product: "mantle",
    apiUrl: MANTLE_API_URL,
    secret: MANTLE_IDP_WEBHOOK_SECRET,
    receiverSecret: "IDP_WEBHOOK_SECRET",
    purpose: "delete the workspace's clients, catalog, quotes, and invoices",
    accountPurpose:
      "remove the deleted account's records from Omni's partner program",
  },
  {
    product: "crystal",
    apiUrl: CRYSTAL_API_URL,
    secret: CRYSTAL_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose:
      "cancel the workspace's sponsorships and delete its creator page and data",
    accountPurpose: "cancel every sponsorship the account pays for",
  },
  {
    product: "halo",
    apiUrl: HALO_API_URL,
    secret: HALO_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose: "cancel the workspace's store subscriptions and delete its stores",
    memberPurpose:
      "revoke the store ownership a removed member held as the stores' creator",
    accountPurpose:
      "cancel every store subscription the account pays for and unlink it from store customers",
  },
  {
    product: "halcyon",
    apiUrl: HALCYON_API_URL,
    secret: HALCYON_IDP_WEBHOOK_SECRET,
    receiverSecret: "IDP_WEBHOOK_SECRET",
    purpose:
      "delete the workspace's saved sites, audits, findings, fixes, and usage records",
    memberPurpose:
      "revoke the API keys a removed member created for the workspace",
    accountPurpose: "revoke every API key the deleted account created",
  },
  {
    product: "chronicle",
    apiUrl: CHRONICLE_API_URL,
    secret: CHRONICLE_IDP_WEBHOOK_SECRET,
    receiverSecret: "IDP_WEBHOOK_SECRET",
    purpose: "delete the workspace's audit log and activity events",
    accountPurpose:
      "clear the account's name, email, IP address, and user agent from the events it performed",
  },
  {
    product: "trellis",
    apiUrl: TRELLIS_API_URL,
    secret: TRELLIS_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose: "delete the workspace's vaults",
    accountPurpose:
      "delete the account's user, the invitations sent to it, and the vaults only it could open, and pass the vaults it alone owned to another member",
  },
  {
    product: "resonance",
    apiUrl: RESONANCE_API_URL,
    secret: RESONANCE_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose:
      "acknowledge it, since each project belongs to one person and nothing is kept for the workspace",
    accountPurpose:
      "delete the account's projects, with their assets and renders, and its user",
  },
  {
    product: "grove",
    apiUrl: GROVE_API_URL,
    secret: GROVE_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose:
      "drop its cached lookup of the workspace, since plants belong to people and nothing is kept for the workspace",
    accountPurpose: "delete the account's user and plants",
  },
  {
    product: "lyra",
    apiUrl: LYRA_API_URL,
    secret: LYRA_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose: "delete its copy of the workspace",
    accountPurpose: "delete the account's user and practice sessions",
  },
  {
    product: "mastic",
    apiUrl: MASTIC_API_URL,
    secret: MASTIC_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose:
      "drop its cached lookup of the workspace, since communities stand on their own and nothing is kept for the workspace",
    accountPurpose:
      "delete the account's user, votes, and memberships, and detach its threads and comments",
  },
  {
    product: "aura",
    apiUrl: AURA_API_URL,
    secret: AURA_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose: "delete the workspace's brand kits and drafts",
    accountPurpose:
      "delete the account's user and drafts, and keep the workspace brand kits it made without a creator",
  },
  {
    product: "blossom",
    apiUrl: BLOSSOM_API_URL,
    secret: BLOSSOM_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose:
      "delete its copy of the workspace with the learning paths, modules, and memberships in it",
    accountPurpose:
      "delete the account's user and memberships, and keep the learning paths it wrote without an author",
  },
  {
    product: "firefly",
    apiUrl: FIREFLY_API_URL,
    secret: FIREFLY_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose: "delete its copy of the workspace",
    accountPurpose: "delete the account's user, shows, and posts",
  },
  {
    product: "nano",
    apiUrl: NANO_API_URL,
    secret: NANO_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose:
      "drop its cached lookup of the workspace, since posts belong to people and nothing is kept for the workspace",
    accountPurpose:
      "delete the account's user with its posts, likes, follows, and federation outbox",
  },
  {
    product: "manifold",
    apiUrl: MANIFOLD_API_URL,
    secret: MANIFOLD_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose:
      "freeze the workspace's namespaces, deactivate their tokens and trusted publishers, and delete its audit entries, keeping published versions readable",
    accountPurpose:
      "deactivate every token and trusted publisher the account made and detach it from them",
  },
  {
    product: "channel",
    apiUrl: CHANNEL_API_URL,
    secret: CHANNEL_IDP_WEBHOOK_SECRET,
    receiverSecret: "IDP_WEBHOOK_SECRET",
    purpose:
      "delete everything in the workspace (posts, media, automations, and connections with their stored platform credentials) and keep its row as a tombstone",
    accountPurpose:
      "delete the account's user, and keep the posts, media, and automations it made in their workspace without an author",
  },
  {
    product: "aspen",
    apiUrl: ASPEN_API_URL,
    secret: ASPEN_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose: "delete the workspace's projects with their builds",
    accountPurpose:
      "delete the account's user, posts, and personal projects, and keep the workspace projects it made without an author",
  },
  {
    product: "prism",
    apiUrl: PRISM_API_URL,
    secret: PRISM_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose:
      "delete the workspace's products with their events, its usage, and its retention floor",
    accountPurpose: "delete the account's user",
  },
  {
    product: "launchpad",
    apiUrl: LAUNCHPAD_API_URL,
    secret: LAUNCHPAD_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose:
      "delete the workspace's listings with their releases, stats, and reports",
    accountPurpose: "delete the account's user",
  },
  {
    product: "facet",
    apiUrl: FACET_API_URL,
    secret: FACET_IDP_WEBHOOK_SECRET,
    receiverSecret: "AUTH_WEBHOOK_SECRET",
    purpose:
      "acknowledge it, since only billing rows are kept for the workspace",
    accountPurpose: "delete the account's user, posts, and generation jobs",
  },
];

/**
 * Seed `<product>-idp-organization-deleted` for each workspace-deletion
 * receiver whose URL and secret are set (see
 * {@link workspaceDeletionReceivers}), plus `<product>-idp-member-removed` and
 * `<product>-idp-user-deleted` for those that ask for them, warning for the
 * rest
 */
export const workspaceDeletionSubscriptions = (
  receivers: {
    product: string;
    apiUrl?: string;
    secret?: string;
    receiverSecret: string;
    purpose: string;
    memberPurpose?: string;
    accountPurpose?: string;
  }[] = workspaceDeletionReceivers(),
  warn: (message: string) => void = console.warn,
) =>
  receivers.flatMap(
    ({ product, apiUrl, secret, purpose, memberPurpose, accountPurpose }) => {
      if (!apiUrl || !secret) {
        const name = product.toUpperCase();
        warn(
          `${name}_API_URL / ${name}_IDP_WEBHOOK_SECRET not set, ${product} workspace-deletion delivery disabled`,
        );
        return [];
      }
      return idpSubscriptions({
        product,
        apiUrl: apiUrl.replace(/\/+$/, ""),
        secret,
        events: [
          { type: "gatekeeper.organization.deleted", purpose },
          ...(memberPurpose
            ? [{ type: "gatekeeper.member.removed", purpose: memberPurpose }]
            : []),
          ...(accountPurpose
            ? [{ type: "gatekeeper.user.deleted", purpose: accountPurpose }]
            : []),
        ],
      });
    },
  );

/** A product whose identity-deletion rows were first registered by hand */
export interface IdentityDeletionReceiver {
  /** Product id, the prefix of its rows' names */
  product: string;
  /** Public API URL */
  apiUrl?: string;
  /** The receiver's own identity webhook secret */
  secret?: string;
  /** What the product does when a workspace is deleted */
  purpose: string;
  /** What the product does when an account is deleted */
  accountPurpose: string;
}

/**
 * Products whose workspace and account deletion rows were registered by hand
 * (scripts/seedSubscriptions.ts), so only the database held them. Runa's
 * secret is runa-api's IDP_WEBHOOK_SECRET; Backfeed's and Synapse's are their
 * AUTH_WEBHOOK_SECRET
 */
export const identityDeletionReceivers = (): IdentityDeletionReceiver[] => [
  {
    product: "runa",
    apiUrl: RUNA_API_URL,
    secret: RUNA_IDP_WEBHOOK_SECRET,
    purpose:
      "revoke the workspace's API tokens and delete everything it keeps for the workspace",
    accountPurpose: "revoke the account's API tokens and delete its user",
  },
  {
    product: "backfeed",
    apiUrl: BACKFEED_API_URL,
    secret: BACKFEED_IDP_WEBHOOK_SECRET,
    purpose: "delete the workspace's projects and status templates",
    accountPurpose: "delete the account's user",
  },
  {
    product: "synapse",
    apiUrl: SYNAPSE_API_URL,
    secret: SYNAPSE_IDP_WEBHOOK_SECRET,
    purpose:
      "revoke and delete the workspace's API keys, with their usage and its workspaces",
    accountPurpose:
      "revoke the account's API keys and erase its personal data and provider keys",
  },
];

/**
 * `<product>-idp-org-deleted` and `<product>-idp-user-deleted` for each
 * receiver whose URL and secret are set, warning for the rest. The names are
 * the hand-registered ones, so {@link createMissingSubscription} recognizes the
 * rows that already exist
 */
export const identityDeletionSubscriptions = (
  receivers: IdentityDeletionReceiver[] = identityDeletionReceivers(),
  warn: (message: string) => void = console.warn,
) =>
  receivers.flatMap(({ product, apiUrl, secret, purpose, accountPurpose }) => {
    if (!apiUrl || !secret) {
      const name = product.toUpperCase();
      warn(
        `${name}_API_URL / ${name}_IDP_WEBHOOK_SECRET not set, a missing ${product} workspace-deletion or account-deletion subscription is not created`,
      );
      return [];
    }
    return idpSubscriptions({
      product,
      apiUrl: apiUrl.replace(/\/+$/, ""),
      secret,
      events: [
        {
          type: "gatekeeper.organization.deleted",
          name: `${product}-idp-org-deleted`,
          transform: ORG_DELETED_TRANSFORM,
          purpose,
        },
        { type: "gatekeeper.user.deleted", purpose: accountPurpose },
      ],
    });
  });

/**
 * JSONata transform: a Mantle CloudEvent envelope to the `{ event, data }` body
 * MyFi's /api/webhooks/mantle dispatches on (`event` is the full CloudEvent
 * type, e.g. `mantle.payment.created`). MyFi verifies the signature over the
 * raw delivered bytes, so key order is free
 */
export const MYFI_MANTLE_TRANSFORM = [
  "{",
  '  "event": type,',
  '  "data": data',
  "}",
].join("\n");

/**
 * Mantle entities MyFi books into a workspace's ledger. One subscription per
 * entity because `matchGlobPattern` treats `*` as `.*`, so a single `mantle.*`
 * would also deliver company, person, product, and numbering events MyFi does
 * not book. Names are stable so re-seeding updates the rows in place; the
 * invoice and quote names match the ones scripts/seedSubscriptions.ts used to
 * register by hand, so those rows are corrected rather than duplicated
 */
export const MYFI_MANTLE_ENTITIES = [
  { entity: "invoice", name: "myfi-mantle-invoices", purpose: "book A/R" },
  {
    entity: "payment",
    name: "myfi-mantle-payments",
    purpose: "book each payment's cash receipt",
  },
  {
    entity: "credit",
    name: "myfi-mantle-credits",
    purpose: "book customer credit issued and applied",
  },
  {
    entity: "quote",
    name: "myfi-mantle-quotes",
    purpose: "audit quote-to-invoice conversions",
  },
] as const;

/**
 * Deliver Mantle ledger events to MyFi, which books invoices, payments, and
 * credits into the workspace's books. Signed `x-webhook-signature` (hex
 * HMAC-SHA256 of the body) with MYFI_MANTLE_WEBHOOK_SECRET, which must equal
 * myfi-api's MANTLE_WEBHOOK_SECRET
 */
export const myfiMantleSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) =>
  MYFI_MANTLE_ENTITIES.map(({ entity, name, purpose }) => ({
    name,
    description: `Deliver mantle.${entity}.* to MyFi to ${purpose}`,
    sourcePattern: "omni.mantle",
    typePattern: `mantle.${entity}.*`,
    targetUrl: `${apiUrl.replace(/\/+$/, "")}/api/webhooks/mantle`,
    hmacSecret: secret,
    signatureHeader: "x-webhook-signature",
    payloadMode: "envelope",
    transform: MYFI_MANTLE_TRANSFORM,
  }));

/**
 * JSONata transform: an Arbor CloudEvent envelope to ids only. Arbor events are
 * fleet-wide (a subscription has no per-repository filter), so Halcyon's forge
 * gets just enough to look up the pull request, change, or grant it may hold,
 * and re-reads everything else from Arbor before acting. `id` is the event id
 * (stable across retries, unlike the per-attempt delivery id) for dedupe.
 * `state` is the check status on `arbor.verification_check.reported`. Fields
 * the event does not carry are omitted
 */
export const HALCYON_ARBOR_TRANSFORM = [
  "{",
  '  "id": id,',
  '  "type": type,',
  '  "repositoryId": data.repositoryId,',
  '  "pullRequestId": data.pullRequestId,',
  '  "changeId": data.changeId,',
  '  "serviceUserId": data.serviceUserId,',
  '  "sourceBranch": data.sourceBranch,',
  '  "state": $exists(data.state) ? data.state : data.status',
  "}",
].join("\n");

/**
 * Arbor events Halcyon's forge tracks its pull requests with: pull request
 * state changes, landed changes, check results, and revoked repository grants
 */
export const HALCYON_ARBOR_EVENTS = [
  {
    name: "halcyon-arbor-pull-requests",
    typePattern: "arbor.pull_request.*",
    purpose: "track the pull requests it opened",
  },
  {
    name: "halcyon-arbor-changes-merged",
    typePattern: "arbor.change.merged",
    purpose: "start verifying fixes once they land",
  },
  {
    name: "halcyon-arbor-verification-checks",
    typePattern: "arbor.verification_check.reported",
    purpose: "gate self-heal merges on check results",
  },
  {
    name: "halcyon-arbor-grants-revoked",
    typePattern: "arbor.product_grant.revoked",
    purpose: "unlink repositories whose grant was revoked",
  },
] as const;

/**
 * Deliver Arbor events to Halcyon's forge at /webhooks/arbor, signed
 * `x-vortex-signature` with HALCYON_ARBOR_EVENTS_SECRET. Envelope mode with
 * {@link HALCYON_ARBOR_TRANSFORM}, so a fleet-wide event carries ids only;
 * the forge drops events for repositories it holds no grant on without
 * storing them
 */
export const halcyonArborSubscriptions = ({
  apiUrl,
  secret,
}: {
  apiUrl: string;
  secret: string;
}) =>
  HALCYON_ARBOR_EVENTS.map(({ name, typePattern, purpose }) => ({
    name,
    description: `Deliver ${typePattern} to Halcyon's forge to ${purpose}`,
    sourcePattern: "omni.arbor",
    typePattern,
    targetUrl: `${apiUrl.replace(/\/+$/, "")}/webhooks/arbor`,
    hmacSecret: secret,
    signatureHeader: "x-vortex-signature",
    payloadMode: "envelope",
    transform: HALCYON_ARBOR_TRANSFORM,
  }));

/**
 * Seed {@link halcyonArborSubscriptions} when the forge URL and secret are
 * set, else warn and seed none, so the subscriptions can ship before the forge
 * host exists
 */
export const halcyonArborDelivery = (
  { apiUrl, secret }: { apiUrl?: string; secret?: string } = {
    apiUrl: HALCYON_FORGE_URL,
    secret: HALCYON_ARBOR_EVENTS_SECRET,
  },
  warn: (message: string) => void = console.warn,
) => {
  if (!apiUrl || !secret) {
    warn(
      "HALCYON_FORGE_URL / HALCYON_ARBOR_EVENTS_SECRET not set, Arbor pull request delivery to Halcyon disabled",
    );
    return [];
  }
  return halcyonArborSubscriptions({ apiUrl, secret });
};

const buildSubscriptions = () => {
  const subscriptions = [];

  if (CHRONICLE_API_URL && CHRONICLE_WEBHOOK_SECRET) {
    subscriptions.push(
      // Backfeed keeps the original (un-suffixed) name so its live subscription
      // row is updated in place rather than orphaned and duplicated
      chronicleSubscription("chronicle-audit-log", "backfeed"),
      chronicleSubscription("chronicle-audit-log-runa", "runa"),
      chronicleSubscription("chronicle-audit-log-channel", "channel"),
      ...HERALD_CHRONICLE_SUBSCRIPTIONS.map((sub) =>
        chronicleSubscription(sub.name, "herald", sub.typePattern),
      ),
      ...HALCYON_CHRONICLE_SUBSCRIPTIONS.map((sub) =>
        chronicleSubscription(sub.name, "halcyon", sub.typePattern),
      ),
    );
  } else {
    console.warn(
      "CHRONICLE_API_URL / CHRONICLE_WEBHOOK_SECRET not set, Chronicle audit-log subscription disabled",
    );
  }

  if (FRACTAL_OPERATOR_WEBHOOK_SECRET) {
    subscriptions.push(
      operatorBillingSubscription(
        "fractal-operator-suspend",
        "aether.billing.suspended",
        "/webhooks/billing/suspended",
      ),
      operatorBillingSubscription(
        "fractal-operator-restore",
        "aether.billing.suspension_lifted",
        "/webhooks/billing/suspension-lifted",
      ),
    );
  } else {
    console.warn(
      "FRACTAL_OPERATOR_WEBHOOK_SECRET not set, Fractal operator billing (suspend/restore) delivery disabled",
    );
  }

  if (HERALD_API_URL && VERIFICATION_WEBHOOK_SECRET) {
    subscriptions.push(heraldVerificationSubscription());
  } else {
    console.warn(
      "HERALD_API_URL / VERIFICATION_WEBHOOK_SECRET not set, Crystal verification email delivery disabled",
    );
  }

  if (SYNAPSE_GATEWAY_URL && AI_SAMPLES_WEBHOOK_SECRET) {
    subscriptions.push(
      ...synapseAiSamplesSubscriptions({
        gatewayUrl: SYNAPSE_GATEWAY_URL,
        secret: AI_SAMPLES_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "SYNAPSE_GATEWAY_URL / AI_SAMPLES_WEBHOOK_SECRET not set, AI training sample erasure delivery disabled",
    );
  }

  if (HERALD_API_URL && MARKETING_CONSENT_WEBHOOK_SECRET) {
    subscriptions.push(heraldMarketingConsentSubscription());
  } else {
    console.warn(
      "HERALD_API_URL / MARKETING_CONSENT_WEBHOOK_SECRET not set, Herald marketing_email opt-out delivery disabled",
    );
  }

  if (OMNI_API_URL && CONSENT_SOURCES_WEBHOOK_SECRET) {
    subscriptions.push(
      ...consentSourcesSubscriptions({
        apiUrl: OMNI_API_URL,
        secret: CONSENT_SOURCES_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "OMNI_API_URL / CONSENT_SOURCES_WEBHOOK_SECRET not set, consent source (sign-up opt-in, account deletion, email unsubscribe) delivery disabled",
    );
  }

  if (MANTLE_API_URL && MANTLE_HERALD_EVENTS_WEBHOOK_SECRET) {
    subscriptions.push(
      mantleHeraldOptOutSubscription({
        apiUrl: MANTLE_API_URL,
        secret: MANTLE_HERALD_EVENTS_WEBHOOK_SECRET,
      }),
      mantleHeraldSignupSubscription({
        apiUrl: MANTLE_API_URL,
        secret: MANTLE_HERALD_EVENTS_WEBHOOK_SECRET,
      }),
      mantleHeraldRemovalSubscription({
        apiUrl: MANTLE_API_URL,
        secret: MANTLE_HERALD_EVENTS_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "MANTLE_API_URL / MANTLE_HERALD_EVENTS_WEBHOOK_SECRET not set, Mantle email consent withdrawal on Herald unsubscribe or removal and newsletter subscribers in people disabled",
    );
  }

  if (MANTLE_API_URL && MANTLE_KEYSTONE_EVENTS_WEBHOOK_SECRET) {
    subscriptions.push(
      mantleKeystoneFormSubscription({
        apiUrl: MANTLE_API_URL,
        secret: MANTLE_KEYSTONE_EVENTS_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "MANTLE_API_URL / MANTLE_KEYSTONE_EVENTS_WEBHOOK_SECRET not set, Keystone form senders in Mantle people disabled",
    );
  }

  if (MANTLE_API_URL && MANTLE_SIGNET_WEBHOOK_SECRET) {
    subscriptions.push(
      ...mantleSignetDocumentsSubscriptions({
        apiUrl: MANTLE_API_URL,
        secret: MANTLE_SIGNET_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "MANTLE_API_URL / MANTLE_SIGNET_WEBHOOK_SECRET not set, Mantle partner onboarding outcomes from Signet disabled",
    );
  }

  if (MANTLE_API_URL && MANTLE_OMNI_PARTNERS_WEBHOOK_SECRET) {
    subscriptions.push(
      ...mantleOmniPartnersSubscriptions({
        apiUrl: MANTLE_API_URL,
        secret: MANTLE_OMNI_PARTNERS_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "MANTLE_API_URL / MANTLE_OMNI_PARTNERS_WEBHOOK_SECRET not set, Omni partner program referrals and invoice credits in Mantle disabled",
    );
  }

  if (MANTLE_API_URL && MANTLE_HALO_PARTNERS_WEBHOOK_SECRET) {
    subscriptions.push(
      ...mantleHaloPartnersSubscriptions({
        apiUrl: MANTLE_API_URL,
        secret: MANTLE_HALO_PARTNERS_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "MANTLE_API_URL / MANTLE_HALO_PARTNERS_WEBHOOK_SECRET not set, partner codes on Halo orders in Mantle disabled",
    );
  }

  if (
    BIFROST_API_URL &&
    (BIFROST_BILLING_WEBHOOK_SECRET || BIFROST_IDP_WEBHOOK_SECRET)
  ) {
    subscriptions.push(
      ...bifrostSubscriptions({
        apiUrl: BIFROST_API_URL,
        billingSecret: BIFROST_BILLING_WEBHOOK_SECRET,
        idpSecret: BIFROST_IDP_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "BIFROST_API_URL / BIFROST_*_WEBHOOK_SECRET not set, Bifrost billing, workspace-deletion, and account-deletion delivery disabled",
    );
  }

  if (TRELLIS_API_URL && TRELLIS_BILLING_WEBHOOK_SECRET) {
    subscriptions.push(
      ...trellisSubscriptions({
        apiUrl: TRELLIS_API_URL,
        billingSecret: TRELLIS_BILLING_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "TRELLIS_API_URL / TRELLIS_BILLING_WEBHOOK_SECRET not set, Trellis vault plan delivery disabled",
    );
  }

  if (KEYSTONE_API_URL && KEYSTONE_IDP_WEBHOOK_SECRET) {
    subscriptions.push(
      ...keystoneSubscriptions({
        apiUrl: KEYSTONE_API_URL,
        secret: KEYSTONE_IDP_WEBHOOK_SECRET,
      }),
      ...keystoneHaloSubscriptions({
        apiUrl: KEYSTONE_API_URL,
        secret: KEYSTONE_IDP_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "KEYSTONE_API_URL / KEYSTONE_IDP_WEBHOOK_SECRET not set, Keystone workspace-deletion, member-departure, and blog-change delivery disabled",
    );
  }

  if (ARBOR_API_URL && ARBOR_IDP_WEBHOOK_SECRET) {
    subscriptions.push(
      ...arborSubscriptions({
        apiUrl: ARBOR_API_URL,
        secret: ARBOR_IDP_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "ARBOR_API_URL / ARBOR_IDP_WEBHOOK_SECRET not set, Arbor workspace-deletion, member-departure, and account-deletion delivery disabled",
    );
  }

  if (BLINK_API_URL && BLINK_IDP_WEBHOOK_SECRET) {
    subscriptions.push(
      ...blinkSubscriptions({
        apiUrl: BLINK_API_URL,
        secret: BLINK_IDP_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "BLINK_API_URL / BLINK_IDP_WEBHOOK_SECRET not set, Blink workspace-deletion and account-deletion delivery disabled",
    );
  }

  if (GAIA_API_URL && GAIA_IDP_WEBHOOK_SECRET) {
    subscriptions.push(
      ...gaiaSubscriptions({
        apiUrl: GAIA_API_URL,
        secret: GAIA_IDP_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "GAIA_API_URL / GAIA_IDP_WEBHOOK_SECRET not set, Gaia workspace-deletion and account-deletion delivery disabled",
    );
  }

  if (RUNA_API_URL && RUNA_IDP_WEBHOOK_SECRET) {
    subscriptions.push(
      ...runaSubscriptions({
        apiUrl: RUNA_API_URL,
        secret: RUNA_IDP_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "RUNA_API_URL / RUNA_IDP_WEBHOOK_SECRET not set, Runa membership event delivery disabled",
    );
  }

  if (VORTEX_PUBLIC_URL && IDP_WEBHOOK_SECRET) {
    subscriptions.push(
      ...vortexSubscriptions({
        apiUrl: VORTEX_PUBLIC_URL,
        secret: IDP_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "VORTEX_PUBLIC_URL / IDP_WEBHOOK_SECRET not set, delivery of member removals, role changes, and workspace and account deletions to Vortex itself disabled",
    );
  }

  if (BILLING_BASE_URL && AETHER_IDP_WEBHOOK_SECRET) {
    subscriptions.push(
      ...aetherSubscriptions({
        apiUrl: BILLING_BASE_URL.replace(/\/+$/, ""),
        secret: AETHER_IDP_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "BILLING_BASE_URL / AETHER_IDP_WEBHOOK_SECRET not set, workspace billing provisioning and removing saved cards on account deletion disabled",
    );
  }

  if (FRACTAL_API_URL && FRACTAL_IDP_WEBHOOK_SECRET) {
    subscriptions.push(
      ...fractalSubscriptions({
        apiUrl: FRACTAL_API_URL,
        secret: FRACTAL_IDP_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "FRACTAL_API_URL / FRACTAL_IDP_WEBHOOK_SECRET not set, Fractal workspace-deletion, workspace-rename, and member-change delivery disabled",
    );
  }

  if (BEACON_GATEWAY_URL && BEACON_IDP_WEBHOOK_SECRET) {
    subscriptions.push(
      ...beaconSubscriptions({
        gatewayUrl: BEACON_GATEWAY_URL,
        apiUrl: BEACON_API_URL,
        secret: BEACON_IDP_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "BEACON_GATEWAY_URL / BEACON_IDP_WEBHOOK_SECRET not set, Beacon account-deletion delivery disabled",
    );
  }

  if (EYRIE_API_URL && EYRIE_IDP_WEBHOOK_SECRET) {
    subscriptions.push(
      ...eyrieSubscriptions({
        apiUrl: EYRIE_API_URL,
        secret: EYRIE_IDP_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "EYRIE_API_URL / EYRIE_IDP_WEBHOOK_SECRET not set, Eyrie account-deletion delivery disabled",
    );
  }

  if (MOMENT_API_URL && MOMENT_IDP_WEBHOOK_SECRET) {
    subscriptions.push(
      ...momentSubscriptions({
        apiUrl: MOMENT_API_URL,
        secret: MOMENT_IDP_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "MOMENT_API_URL / MOMENT_IDP_WEBHOOK_SECRET not set, Moment account-deletion delivery disabled",
    );
  }

  subscriptions.push(...workspaceDeletionSubscriptions());

  if (CRYSTAL_API_URL && CRYSTAL_IDP_WEBHOOK_SECRET)
    subscriptions.push(
      crystalOrgUpdatedSubscription({
        apiUrl: CRYSTAL_API_URL,
        secret: CRYSTAL_IDP_WEBHOOK_SECRET,
      }),
    );
  else
    console.warn(
      "CRYSTAL_API_URL / CRYSTAL_IDP_WEBHOOK_SECRET not set, Crystal workspace identity (name, avatar, banner) delivery disabled",
    );

  if (MYFI_API_URL && MYFI_MANTLE_WEBHOOK_SECRET) {
    subscriptions.push(
      ...myfiMantleSubscriptions({
        apiUrl: MYFI_API_URL,
        secret: MYFI_MANTLE_WEBHOOK_SECRET,
      }),
    );
  } else {
    console.warn(
      "MYFI_API_URL / MYFI_MANTLE_WEBHOOK_SECRET not set, Mantle to MyFi ledger delivery disabled",
    );
  }

  if (HERALD_API_URL && HERALD_IDP_WEBHOOK_SECRET)
    subscriptions.push(
      ...heraldMemberSubscriptions({
        apiUrl: HERALD_API_URL,
        secret: HERALD_IDP_WEBHOOK_SECRET,
      }),
    );
  else
    console.warn(
      "HERALD_API_URL / HERALD_IDP_WEBHOOK_SECRET not set, Herald team and marketing audience identity delivery disabled",
    );

  subscriptions.push(...halcyonArborDelivery());

  if (BLINK_API_URL && BLINK_HEIMDALL_WEBHOOK_SECRET)
    subscriptions.push(
      blinkHeimdallSubscription({
        apiUrl: BLINK_API_URL,
        secret: BLINK_HEIMDALL_WEBHOOK_SECRET,
      }),
      blinkHeimdallCaseSubscription({
        apiUrl: BLINK_API_URL,
        secret: BLINK_HEIMDALL_WEBHOOK_SECRET,
      }),
    );
  else
    console.warn(
      "BLINK_API_URL / BLINK_HEIMDALL_WEBHOOK_SECRET not set, Blink takedowns from Heimdall disabled",
    );

  if (ASPEN_API_URL && ASPEN_DECISION_WEBHOOK_SECRET)
    subscriptions.push(
      aspenDecisionSubscription({
        apiUrl: ASPEN_API_URL,
        secret: ASPEN_DECISION_WEBHOOK_SECRET,
      }),
    );
  else
    console.warn(
      "ASPEN_API_URL / ASPEN_DECISION_WEBHOOK_SECRET not set, Aspen closed-beta decision delivery disabled",
    );

  return subscriptions;
};

/** A seeded subscription's delivery retry columns */
type RetryPolicy = {
  maxRetries: number;
  initialBackoffMs: number;
  backoffMultiplier: number;
};

/** Whether a seeded subscription sets its own retry policy */
const hasRetryPolicy = (subscription: object): subscription is RetryPolicy =>
  "maxRetries" in subscription;

/** A subscription this seed owns, as the builders above return them */
type SeededSubscription = ReturnType<typeof buildSubscriptions>[number];

/**
 * Write one seeded subscription for the platform organization: update the row
 * of that name in place (so its delivery history stays), or create it. Every
 * column the seed owns is written, its CEL `condition` included, so a
 * condition added, changed or dropped here reaches the stored row. A retry
 * policy is written too when the subscription sets one, so a row seeded before
 * the policy was added picks it up
 */
export const upsertSeededSubscription = async (
  // biome-ignore lint/suspicious/noExplicitAny: shared db client type, matches sibling seeds
  db: any,
  organizationId: string,
  subscription: SeededSubscription,
): Promise<void> => {
  const condition = "condition" in subscription ? subscription.condition : null;
  const retry = hasRetryPolicy(subscription)
    ? {
        maxRetries: subscription.maxRetries,
        initialBackoffMs: subscription.initialBackoffMs,
        backoffMultiplier: subscription.backoffMultiplier,
      }
    : {};
  const existing = await db.query.eventSubscriptionTable.findFirst({
    where: and(
      eq(eventSubscriptionTable.name, subscription.name),
      eq(eventSubscriptionTable.organizationId, organizationId),
    ),
    columns: { id: true },
  });

  if (existing) {
    await db
      .update(eventSubscriptionTable)
      .set({
        description: subscription.description,
        sourcePattern: subscription.sourcePattern,
        typePattern: subscription.typePattern,
        condition,
        ...targetColumns(subscription.targetUrl),
        hmacSecret: subscription.hmacSecret,
        signatureHeader: subscription.signatureHeader,
        payloadMode: subscription.payloadMode,
        transform: subscription.transform,
        ...retry,
        enabled: true,
      })
      .where(eq(eventSubscriptionTable.id, existing.id));
  } else {
    await db.insert(eventSubscriptionTable).values({
      ...subscription,
      condition,
      ...targetColumns(subscription.targetUrl),
      organizationId,
      enabled: true,
    });
  }
};

/**
 * Create a subscription for an organization only when it has no row of that
 * name. Unlike {@link upsertSeededSubscription}, an existing row is left
 * exactly as it is (target, secret, transform and whether it is enabled; only
 * {@link raiseDeletionRetryPolicy} may raise its retry policy), so a
 * live hand-registered row keeps delivering unchanged and one an operator
 * turned off stays off. It also means a rotated secret or a new URL does not
 * reach an existing row from here
 * @returns Whether a row was created
 */
export const createMissingSubscription = async (
  // biome-ignore lint/suspicious/noExplicitAny: shared db client type, matches sibling seeds
  db: any,
  organizationId: string,
  subscription: ReturnType<typeof identityDeletionSubscriptions>[number],
): Promise<boolean> => {
  const created = await db
    .insert(eventSubscriptionTable)
    .values({
      ...subscription,
      ...targetColumns(subscription.targetUrl),
      organizationId,
      enabled: true,
    })
    .onConflictDoNothing({
      target: [
        eventSubscriptionTable.organizationId,
        eventSubscriptionTable.name,
      ],
    })
    .returning({ id: eventSubscriptionTable.id });

  return created.length > 0;
};

/** vortex-worker's limits on a deletion (its subscription-delivery engine) */
const WORKER_MAX_DELETION_RETRIES = 29;
const WORKER_MIN_BACKOFF_MS = 1_000;
const WORKER_MAX_BACKOFF_MS = 60 * 60 * 1000;

/**
 * How long vortex-worker keeps retrying a deletion under a policy, before
 * jitter: the sum of its backoffs, within the worker's limits
 */
export const deletionRetryWindowMs = ({
  maxRetries,
  initialBackoffMs,
  backoffMultiplier,
}: RetryPolicy): number => {
  let window = 0;
  let backoff = Math.max(initialBackoffMs, WORKER_MIN_BACKOFF_MS);
  for (let i = 0; i < Math.min(maxRetries, WORKER_MAX_DELETION_RETRIES); i++) {
    window += Math.min(backoff, WORKER_MAX_BACKOFF_MS);
    backoff *= Math.max(backoffMultiplier, 1);
  }
  return window;
};

/**
 * Give every account and workspace deletion subscription of an organization
 * {@link DELETION_RETRY_POLICY}, however its row was created, unless its own
 * policy already retries for at least as long. Only the three retry columns are
 * written, and only while they still hold the values read, so a change landing
 * meanwhile is kept. Deliveries already waiting follow the new policy from
 * their next attempt
 * @returns How many rows were raised
 */
export const raiseDeletionRetryPolicy = async (
  // biome-ignore lint/suspicious/noExplicitAny: shared db client type, matches sibling seeds
  db: any,
  organizationId: string,
): Promise<number> => {
  const rows: (RetryPolicy & { id: string })[] = await db
    .select({
      id: eventSubscriptionTable.id,
      maxRetries: eventSubscriptionTable.maxRetries,
      initialBackoffMs: eventSubscriptionTable.initialBackoffMs,
      backoffMultiplier: eventSubscriptionTable.backoffMultiplier,
    })
    .from(eventSubscriptionTable)
    .where(
      and(
        eq(eventSubscriptionTable.organizationId, organizationId),
        inArray(eventSubscriptionTable.typePattern, [...DELETION_EVENT_TYPES]),
      ),
    );

  const target = deletionRetryWindowMs(DELETION_RETRY_POLICY);
  let raised = 0;

  for (const row of rows) {
    if (deletionRetryWindowMs(row) >= target) continue;
    const updated = await db
      .update(eventSubscriptionTable)
      .set({ ...DELETION_RETRY_POLICY })
      .where(
        and(
          eq(eventSubscriptionTable.id, row.id),
          eq(eventSubscriptionTable.maxRetries, row.maxRetries),
          eq(eventSubscriptionTable.initialBackoffMs, row.initialBackoffMs),
          eq(eventSubscriptionTable.backoffMultiplier, row.backoffMultiplier),
        ),
      )
      .returning({ id: eventSubscriptionTable.id });
    raised += updated.length;
  }

  return raised;
};

/**
 * Subscriptions this seed deletes at boot: ones registered by hand (or by
 * scripts/seedSubscriptions.ts) that are replaced or no longer needed, so
 * retiring one is a reviewed change here rather than a manual DB edit.
 * `aether-idp` (gatekeeper.user.* to Aether, registered 2026-08) provisioned a
 * user-entity billing account on every sign-up, which no product bills any
 * more, and doubled user.deleted, which aether-idp-user-deleted delivers.
 * `facet-platform-consent` (platform.consent.changed to Facet) erased Facet's
 * own AI training samples; Facet keeps none now, and the Synapse gateway
 * erases them instead (synapse-ai-samples-consent)
 */
export const RETIRED_SUBSCRIPTIONS: readonly string[] = [
  "aether-idp",
  "facet-platform-consent",
];

/**
 * Seed system event subscriptions for the platform organization.
 * @param db - Database client.
 * @param organizationId - Platform organization that owns the rows.
 * @param identityReceivers - Products whose missing deletion rows are created.
 */
async function seedEventSubscriptions(
  // biome-ignore lint/suspicious/noExplicitAny: shared db client type, matches sibling seeds
  db: any,
  organizationId: string,
  identityReceivers: IdentityDeletionReceiver[] = identityDeletionReceivers(),
) {
  let seeded = 0;

  for (const subscription of buildSubscriptions()) {
    await upsertSeededSubscription(db, organizationId, subscription);
    seeded++;
  }

  for (const subscription of identityDeletionSubscriptions(identityReceivers)) {
    if (await createMissingSubscription(db, organizationId, subscription))
      seeded++;
  }

  const entitlements = await seedEntitlementSubscriptions(db, organizationId);
  seeded += entitlements.updated + entitlements.created;

  const retired = await db
    .delete(eventSubscriptionTable)
    .where(
      and(
        inArray(eventSubscriptionTable.name, [...RETIRED_SUBSCRIPTIONS]),
        eq(eventSubscriptionTable.organizationId, organizationId),
      ),
    )
    .returning({ name: eventSubscriptionTable.name });

  // Last, so it covers the rows created above
  const raised = await raiseDeletionRetryPolicy(db, organizationId);

  // biome-ignore lint/suspicious/noConsole: Seed script logging
  console.log(
    `Seeded ${seeded} event subscriptions${retired.length > 0 ? `, retired ${retired.map((r: { name: string }) => r.name).join(", ")}` : ""}${raised > 0 ? `, raised the retry policy of ${raised} deletion subscriptions` : ""}`,
  );
}

export default seedEventSubscriptions;
