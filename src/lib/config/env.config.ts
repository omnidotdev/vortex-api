/**
 * Environment variables with validation.
 *
 * Required variables are validated at startup to fail fast.
 */

// Individual `const X = process.env.X` declarations rather than one
// `const { ... } = process.env` destructuring: `bun build` mangles the
// destructuring pattern under this bundle (it emits TDZ references to the
// bare consts, crashing at boot with `ReferenceError: <VAR> is not defined`).
// Plain const initializers bundle cleanly.
const NODE_ENV = process.env.NODE_ENV;
const PORT = process.env.PORT ?? "4000";
const HOST = process.env.HOST ?? "0.0.0.0";
const DATABASE_URL = process.env.DATABASE_URL;
const AUTH_BASE_URL = process.env.AUTH_BASE_URL;
// Comma-separated audiences a JWT access token must carry (defaults to
// https://api.vortex.omni.dev). Opaque tokens carry none and are checked by
// userinfo
const AUTH_AUDIENCE = process.env.AUTH_AUDIENCE;
// Comma-separated OAuth client ids of Vortex's own sign-in clients. An opaque
// token from any other client is logged or refused (see AUTH_AUDIENCE_MODE).
// Unset accepts opaque tokens from any client
const AUTH_CLIENT_IDS = process.env.AUTH_CLIENT_IDS;
// `log` (default) accepts a token issued for another API or client and logs
// it; `enforce` refuses it
const AUTH_AUDIENCE_MODE = process.env.AUTH_AUDIENCE_MODE;
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY;
// Unset uses the armor plugin default sized to the app's largest query
const GRAPHQL_MAX_COMPLEXITY_COST = process.env.GRAPHQL_MAX_COMPLEXITY_COST;
const CORS_ALLOWED_ORIGINS = process.env.CORS_ALLOWED_ORIGINS;
const AUTH_DEBUG = process.env.AUTH_DEBUG;
const CACHE_URL = process.env.CACHE_URL;
// billing
const BILLING_BASE_URL = process.env.BILLING_BASE_URL;
const BILLING_WEBHOOK_SECRET = process.env.BILLING_WEBHOOK_SECRET;
const BILLING_SERVICE_API_KEY = process.env.BILLING_SERVICE_API_KEY;
// PDP authorization
const AUTHZ_API_URL = process.env.AUTHZ_API_URL;
const AUTHZ_SERVICE_KEY = process.env.AUTHZ_SERVICE_KEY;
// AuthZ sync webhook (for receiving tuple sync requests from apps)
const AUTHZ_WEBHOOK_SECRET = process.env.AUTHZ_WEBHOOK_SECRET;
// Search bootstrap webhook (for initializing Meilisearch)
const SEARCH_BOOTSTRAP_WEBHOOK_SECRET =
  process.env.SEARCH_BOOTSTRAP_WEBHOOK_SECRET;
// Audit log webhook (for receiving audit events from apps)
const AUDIT_WEBHOOK_SECRET = process.env.AUDIT_WEBHOOK_SECRET;
// Platform organization (owns built-in event schemas)
const PLATFORM_ORG_ID = process.env.PLATFORM_ORG_ID;
// Internal hosts that platform-org requests may reach past the outbound SSRF
// guard (comma-separated exact hostnames, e.g. an in-cluster operator
// webhook). Never honored for tenant orgs
const VORTEX_INTERNAL_HOST_WHITELIST = (
  process.env.VORTEX_INTERNAL_HOST_WHITELIST ?? ""
)
  .split(",")
  .map((host) => host.trim().toLowerCase().replace(/\.+$/, ""))
  .filter(Boolean);
// Chronicle audit-log ingest (CHRONICLE_WEBHOOK_SECRET must match Chronicle's VORTEX_WEBHOOK_SECRET)
const CHRONICLE_API_URL = process.env.CHRONICLE_API_URL;
const CHRONICLE_WEBHOOK_SECRET = process.env.CHRONICLE_WEBHOOK_SECRET;
// Fractal operator billing webhooks: Vortex delivers aether.billing.suspended /
// .suspension_lifted to the operator so paused/suspended workspaces scale to zero
// and resume. Delivered in-cluster, so the URL defaults to the in-cluster
// service. The operator verifies the HMAC signature, so the secret must match
// its FRACTAL_PLATFORM_WEBHOOK_SECRET
const FRACTAL_OPERATOR_WEBHOOK_URL =
  process.env.FRACTAL_OPERATOR_WEBHOOK_URL ??
  "http://fractal-operator-webhook.fractal-system.svc.cluster.local:8082";
const FRACTAL_OPERATOR_WEBHOOK_SECRET =
  process.env.FRACTAL_OPERATOR_WEBHOOK_SECRET;
// Herald verification email delivery: Vortex delivers
// crystal.organization_verification.* to Herald's webhook so it emails workspace
// owners. HMAC-signed over the public API URL, so both the URL and the secret
// must be set for the subscription to be seeded
const HERALD_API_URL = process.env.HERALD_API_URL;
const VERIFICATION_WEBHOOK_SECRET = process.env.VERIFICATION_WEBHOOK_SECRET;
// AI training sample erasure: Vortex delivers platform.consent.changed and
// gatekeeper.user.deleted to the Synapse gateway's /webhooks/ai-samples, so
// turning off "Help improve Omni's AI" or deleting the account erases the
// person's stored samples. HMAC-signed, so both the public gateway URL and the
// secret (the gateway's AI_SAMPLES_WEBHOOK_SECRET) must be set for the
// subscriptions to be seeded
const SYNAPSE_GATEWAY_URL = process.env.SYNAPSE_GATEWAY_URL;
const AI_SAMPLES_WEBHOOK_SECRET = process.env.AI_SAMPLES_WEBHOOK_SECRET;
// Secret signing platform.consent.changed deliveries to Herald, which suppresses
// a user's marketing email on a marketing_email opt-out. Must equal Herald's
// MARKETING_CONSENT_WEBHOOK_SECRET; both HERALD_API_URL and this must be set for
// the subscription to be seeded
const MARKETING_CONSENT_WEBHOOK_SECRET =
  process.env.MARKETING_CONSENT_WEBHOOK_SECRET;
// Marketing consent sources: Vortex delivers gatekeeper.user.created (sign-up
// opt-in) and herald.contact.unsubscribed (email unsubscribe) to omni-api's
// /webhooks/consent-sources, which records them in the consent ledger.
// HMAC-signed over the public API URL; CONSENT_SOURCES_WEBHOOK_SECRET must equal
// omni-api's CONSENT_SOURCES_WEBHOOK_SECRET, and both must be set for the
// subscriptions to be seeded
const OMNI_API_URL = process.env.OMNI_API_URL;
const CONSENT_SOURCES_WEBHOOK_SECRET =
  process.env.CONSENT_SOURCES_WEBHOOK_SECRET;
// Bifrost workspace billing + identity delivery: Vortex delivers
// aether.entitlement.* to Bifrost's /webhooks/billing (plan-limit cache) and
// gatekeeper.organization.deleted and gatekeeper.user.deleted to its
// /webhooks/idp (workspace and account teardown).
// HMAC-signed over the public API URL; each secret must equal Bifrost's
// BILLING_WEBHOOK_SECRET / AUTH_WEBHOOK_SECRET, and a subscription is seeded only
// when the URL and its secret are both set
const BIFROST_API_URL = process.env.BIFROST_API_URL;
const BIFROST_BILLING_WEBHOOK_SECRET =
  process.env.BIFROST_BILLING_WEBHOOK_SECRET;
const BIFROST_IDP_WEBHOOK_SECRET = process.env.BIFROST_IDP_WEBHOOK_SECRET;
// Trellis vault plan delivery: Vortex delivers aether.entitlement.* to
// Trellis's /webhooks/entitlements (plan-limit cache). HMAC-signed over the
// public API URL; the secret must equal trellis-api's BILLING_WEBHOOK_SECRET,
// and the subscription is seeded only when both are set
const TRELLIS_API_URL = process.env.TRELLIS_API_URL;
const TRELLIS_BILLING_WEBHOOK_SECRET =
  process.env.TRELLIS_BILLING_WEBHOOK_SECRET;
// Plan delivery to the hand-registered entitlement receivers (Arbor, Runa,
// Backfeed, Synapse, and Vortex's own /webhooks/entitlements): their
// `<product>-entitlements` rows are kept in step at boot. Each secret must equal
// the receiver's BILLING_WEBHOOK_SECRET and each URL is its public API URL; both
// are optional, an unset one keeps the row's current value, and a row that does
// not exist yet is created only when both are set
const ARBOR_API_URL = process.env.ARBOR_API_URL;
const ARBOR_BILLING_WEBHOOK_SECRET = process.env.ARBOR_BILLING_WEBHOOK_SECRET;
const RUNA_API_URL = process.env.RUNA_API_URL;
const RUNA_BILLING_WEBHOOK_SECRET = process.env.RUNA_BILLING_WEBHOOK_SECRET;
const BACKFEED_API_URL = process.env.BACKFEED_API_URL;
const BACKFEED_BILLING_WEBHOOK_SECRET =
  process.env.BACKFEED_BILLING_WEBHOOK_SECRET;
const SYNAPSE_API_URL = process.env.SYNAPSE_API_URL;
const SYNAPSE_BILLING_WEBHOOK_SECRET =
  process.env.SYNAPSE_BILLING_WEBHOOK_SECRET;
const VORTEX_BILLING_WEBHOOK_SECRET = process.env.VORTEX_BILLING_WEBHOOK_SECRET;
// Keystone workspace teardown and notification cleanup: Vortex delivers
// gatekeeper.organization.deleted, gatekeeper.member.removed, and
// gatekeeper.user.deleted to Keystone's /webhooks/idp. The secret must equal
// keystone-api's AUTH_WEBHOOK_SECRET; seeded only when both are set
const KEYSTONE_API_URL = process.env.KEYSTONE_API_URL;
const KEYSTONE_IDP_WEBHOOK_SECRET = process.env.KEYSTONE_IDP_WEBHOOK_SECRET;
// Arbor workspace teardown and repository access: Vortex delivers
// gatekeeper.organization.deleted, gatekeeper.member.removed, and
// gatekeeper.user.deleted to arbor-api's /webhooks/idp (at ARBOR_API_URL,
// declared above). The secret must equal arbor-api's IDP_WEBHOOK_SECRET;
// seeded only when both are set
const ARBOR_IDP_WEBHOOK_SECRET = process.env.ARBOR_IDP_WEBHOOK_SECRET;
// Runa membership events: Vortex delivers gatekeeper.member.* (added, removed,
// role_changed) to runa-api's /webhooks/idp (at RUNA_API_URL, declared above).
// The secret must equal runa-api's IDP_WEBHOOK_SECRET; seeded only when both
// are set
const RUNA_IDP_WEBHOOK_SECRET = process.env.RUNA_IDP_WEBHOOK_SECRET;
// Workspace and account deletions to backfeed-api and synapse-api (Runa's use
// the secret above): Vortex delivers gatekeeper.organization.deleted and
// gatekeeper.user.deleted to their /webhooks/idp (at BACKFEED_API_URL and
// SYNAPSE_API_URL, declared above). Each secret must equal the receiver's
// AUTH_WEBHOOK_SECRET; a missing subscription is created only when both are set
// and an existing one is never changed
const BACKFEED_IDP_WEBHOOK_SECRET = process.env.BACKFEED_IDP_WEBHOOK_SECRET;
const SYNAPSE_IDP_WEBHOOK_SECRET = process.env.SYNAPSE_IDP_WEBHOOK_SECRET;
// Fractal workspace teardown: Vortex delivers gatekeeper.organization.deleted
// to fractal-api's /webhooks/idp, which deletes the workspace's projects, and
// gatekeeper.organization.updated, which moves a renamed workspace's projects to
// its new handle. The secret must equal fractal-api's IDP_WEBHOOK_SECRET;
// seeded only when both are set
const FRACTAL_API_URL = process.env.FRACTAL_API_URL;
const FRACTAL_IDP_WEBHOOK_SECRET = process.env.FRACTAL_IDP_WEBHOOK_SECRET;
// Aether (BILLING_BASE_URL) /webhooks/idp secret: Aether's IDP_WEBHOOK_SECRET
const AETHER_IDP_WEBHOOK_SECRET = process.env.AETHER_IDP_WEBHOOK_SECRET;
// Eyrie account deletion: Vortex delivers gatekeeper.user.deleted to
// eyrie-api's /webhooks/idp, which deletes the account's Eyrie data. The secret
// must equal eyrie-api's AUTH_WEBHOOK_SECRET; seeded only when both are set
const EYRIE_API_URL = process.env.EYRIE_API_URL;
// Beacon account deletion: Vortex delivers gatekeeper.user.deleted to the
// Beacon gateway's /api/webhooks/idp, which deletes the account's chat
// history, memories, and settings. The secret must equal the gateway's
// IDP_WEBHOOK_SECRET; seeded only when both are set
const BEACON_GATEWAY_URL = process.env.BEACON_GATEWAY_URL;
// beacon-api's /webhooks/idp also gets the deletion (same secret), deleting
// the account's synced memories; left out when unset
const BEACON_API_URL = process.env.BEACON_API_URL;
const BEACON_IDP_WEBHOOK_SECRET = process.env.BEACON_IDP_WEBHOOK_SECRET;
const EYRIE_IDP_WEBHOOK_SECRET = process.env.EYRIE_IDP_WEBHOOK_SECRET;
// Moment account deletion: Vortex delivers gatekeeper.user.deleted to
// moment-api's /webhooks/idp, which deletes the account's Moment data. The
// secret must equal moment-api's AUTH_WEBHOOK_SECRET; seeded only when both are
// set
const MOMENT_API_URL = process.env.MOMENT_API_URL;
const MOMENT_IDP_WEBHOOK_SECRET = process.env.MOMENT_IDP_WEBHOOK_SECRET;
// Workspace teardown in more products: Vortex delivers
// gatekeeper.organization.deleted to each product's /webhooks/idp, which
// deletes what it keeps for the workspace. Each secret must equal the
// product's own identity webhook secret (named in workspaceDeletionReceivers);
// a product's subscription is seeded only when its URL and secret are both set
// (HERALD_API_URL is declared above)
const HERALD_IDP_WEBHOOK_SECRET = process.env.HERALD_IDP_WEBHOOK_SECRET;
const CRYSTAL_API_URL = process.env.CRYSTAL_API_URL;
const CRYSTAL_IDP_WEBHOOK_SECRET = process.env.CRYSTAL_IDP_WEBHOOK_SECRET;
const HALO_API_URL = process.env.HALO_API_URL;
const HALO_IDP_WEBHOOK_SECRET = process.env.HALO_IDP_WEBHOOK_SECRET;
const HALCYON_API_URL = process.env.HALCYON_API_URL;
const HALCYON_IDP_WEBHOOK_SECRET = process.env.HALCYON_IDP_WEBHOOK_SECRET;
// Chronicle's identity webhook secret (its IDP_WEBHOOK_SECRET); its URL is
// CHRONICLE_API_URL above
const CHRONICLE_IDP_WEBHOOK_SECRET = process.env.CHRONICLE_IDP_WEBHOOK_SECRET;
// Account and workspace teardown in Trellis, Resonance, Grove, Lyra, Mastic,
// Aura, Blossom and Firefly: Vortex delivers gatekeeper.organization.deleted and
// gatekeeper.user.deleted to each product's /webhooks/idp. Each secret must
// equal the product's AUTH_WEBHOOK_SECRET; its subscriptions are seeded only
// when its URL and secret are both set (TRELLIS_API_URL is declared above)
const TRELLIS_IDP_WEBHOOK_SECRET = process.env.TRELLIS_IDP_WEBHOOK_SECRET;
const RESONANCE_API_URL = process.env.RESONANCE_API_URL;
const RESONANCE_IDP_WEBHOOK_SECRET = process.env.RESONANCE_IDP_WEBHOOK_SECRET;
const GROVE_API_URL = process.env.GROVE_API_URL;
const GROVE_IDP_WEBHOOK_SECRET = process.env.GROVE_IDP_WEBHOOK_SECRET;
const LYRA_API_URL = process.env.LYRA_API_URL;
const LYRA_IDP_WEBHOOK_SECRET = process.env.LYRA_IDP_WEBHOOK_SECRET;
const MASTIC_API_URL = process.env.MASTIC_API_URL;
const MASTIC_IDP_WEBHOOK_SECRET = process.env.MASTIC_IDP_WEBHOOK_SECRET;
const AURA_API_URL = process.env.AURA_API_URL;
const AURA_IDP_WEBHOOK_SECRET = process.env.AURA_IDP_WEBHOOK_SECRET;
const BLOSSOM_API_URL = process.env.BLOSSOM_API_URL;
const BLOSSOM_IDP_WEBHOOK_SECRET = process.env.BLOSSOM_IDP_WEBHOOK_SECRET;
const FIREFLY_API_URL = process.env.FIREFLY_API_URL;
const FIREFLY_IDP_WEBHOOK_SECRET = process.env.FIREFLY_IDP_WEBHOOK_SECRET;
// Account and workspace teardown in Nano, Manifold and Channel, the same pair
// of events to each product's /webhooks/idp. Nano's and Manifold's secrets must
// equal their AUTH_WEBHOOK_SECRET, Channel's its IDP_WEBHOOK_SECRET; a
// product's subscriptions are seeded only when its URL and secret are both set
const NANO_API_URL = process.env.NANO_API_URL;
const NANO_IDP_WEBHOOK_SECRET = process.env.NANO_IDP_WEBHOOK_SECRET;
const MANIFOLD_API_URL = process.env.MANIFOLD_API_URL;
const MANIFOLD_IDP_WEBHOOK_SECRET = process.env.MANIFOLD_IDP_WEBHOOK_SECRET;
const CHANNEL_API_URL = process.env.CHANNEL_API_URL;
const CHANNEL_IDP_WEBHOOK_SECRET = process.env.CHANNEL_IDP_WEBHOOK_SECRET;
// Account and workspace teardown in Aspen, Prism, Launchpad and Facet, the same
// pair of events to each product's /webhooks/idp. Each secret must equal the
// product's AUTH_WEBHOOK_SECRET; its subscriptions are seeded only when its URL
// and secret are both set
const ASPEN_API_URL = process.env.ASPEN_API_URL;
const ASPEN_IDP_WEBHOOK_SECRET = process.env.ASPEN_IDP_WEBHOOK_SECRET;
// Closed-beta decisions to Aspen's /webhooks/vortex; must equal aspen-api's
// VORTEX_WEBHOOK_SECRET
const ASPEN_DECISION_WEBHOOK_SECRET = process.env.ASPEN_DECISION_WEBHOOK_SECRET;
const PRISM_API_URL = process.env.PRISM_API_URL;
const PRISM_IDP_WEBHOOK_SECRET = process.env.PRISM_IDP_WEBHOOK_SECRET;
const LAUNCHPAD_API_URL = process.env.LAUNCHPAD_API_URL;
const LAUNCHPAD_IDP_WEBHOOK_SECRET = process.env.LAUNCHPAD_IDP_WEBHOOK_SECRET;
const FACET_API_URL = process.env.FACET_API_URL;
const FACET_IDP_WEBHOOK_SECRET = process.env.FACET_IDP_WEBHOOK_SECRET;
// Blink takedowns from Heimdall: Vortex delivers heimdall.report.resolved for
// Blink to blink-api's /webhooks/heimdall, which takes reported content down or
// restores it. The secret must equal the one blink-api verifies those
// deliveries with; the subscription is seeded only when both are set
const BLINK_API_URL = process.env.BLINK_API_URL;
const BLINK_HEIMDALL_WEBHOOK_SECRET = process.env.BLINK_HEIMDALL_WEBHOOK_SECRET;
// Blink workspace and account teardown: Vortex delivers
// gatekeeper.organization.deleted and gatekeeper.user.deleted to blink-api's
// /webhooks/idp (at BLINK_API_URL, declared above), which deletes the
// workspace's profiles, and for an account keeps the pages it made at a
// neutral address and deletes its QR codes and user. The secret must equal
// blink-api's IDP_WEBHOOK_SECRET; seeded only when both are set
const BLINK_IDP_WEBHOOK_SECRET = process.env.BLINK_IDP_WEBHOOK_SECRET;
// Gaia workspace and account teardown: Vortex delivers
// gatekeeper.organization.deleted and gatekeeper.user.deleted to gaia-api's
// /webhooks/idp, which soft-deletes the workspace and deletes the account's
// Gaia user. The secret must equal gaia-api's AUTH_WEBHOOK_SECRET; seeded only
// when both are set
const GAIA_API_URL = process.env.GAIA_API_URL;
const GAIA_IDP_WEBHOOK_SECRET = process.env.GAIA_IDP_WEBHOOK_SECRET;
/** Halcyon's forge worker, which tracks its pull requests in Arbor repositories */
const HALCYON_FORGE_URL = process.env.HALCYON_FORGE_URL;
/** Signs Arbor event deliveries to the forge, which verifies them with the same value */
const HALCYON_ARBOR_EVENTS_SECRET = process.env.HALCYON_ARBOR_EVENTS_SECRET;
const SIGNET_API_URL = process.env.SIGNET_API_URL;
const SIGNET_IDP_WEBHOOK_SECRET = process.env.SIGNET_IDP_WEBHOOK_SECRET;
const MYFI_API_URL = process.env.MYFI_API_URL;
// Mantle people consent: Vortex delivers herald.contact.unsubscribed to
// mantle-api's /webhooks/herald-events, which withdraws the email consent of a
// person who left a Mantle-backed audience. The secret must equal mantle-api's
// HERALD_EVENTS_WEBHOOK_SECRET; seeded only when it and MANTLE_API_URL are set
const MANTLE_HERALD_EVENTS_WEBHOOK_SECRET =
  process.env.MANTLE_HERALD_EVENTS_WEBHOOK_SECRET;
// Mantle people from Keystone: Vortex delivers keystone.form.submitted to
// mantle-api's /webhooks/keystone-events, which adds a site's form senders to
// the workspace's people when it turned that on. The secret must equal
// mantle-api's KEYSTONE_EVENTS_WEBHOOK_SECRET; seeded only when it and
// MANTLE_API_URL are set
const MANTLE_KEYSTONE_EVENTS_WEBHOOK_SECRET =
  process.env.MANTLE_KEYSTONE_EVENTS_WEBHOOK_SECRET;
// Mantle partner onboarding: Vortex delivers signet.document.completed and
// signet.document.voided to mantle-api's /webhooks/signet. The secret must
// equal mantle-api's SIGNET_EVENTS_WEBHOOK_SECRET; seeded only when it and
// MANTLE_API_URL are set
const MANTLE_SIGNET_WEBHOOK_SECRET = process.env.MANTLE_SIGNET_WEBHOOK_SECRET;
// Omni's partner program: Vortex delivers gatekeeper.user.referred,
// aether.invoice.paid, aether.invoice.refunded and aether.invoice.disputed to
// mantle-api's /webhooks/omni-partners. The secret must equal mantle-api's
// OMNI_PARTNERS_WEBHOOK_SECRET; seeded only when it and MANTLE_API_URL are set
const MANTLE_OMNI_PARTNERS_WEBHOOK_SECRET =
  process.env.MANTLE_OMNI_PARTNERS_WEBHOOK_SECRET;
// Partner codes on Halo orders: Vortex delivers halo.order.confirmed,
// halo.order.cancelled, halo.payment.refunded and halo.payment.disputed to
// mantle-api's /webhooks/halo-partners. The secret must equal mantle-api's
// HALO_PARTNERS_WEBHOOK_SECRET; seeded only when it and MANTLE_API_URL are set
const MANTLE_HALO_PARTNERS_WEBHOOK_SECRET =
  process.env.MANTLE_HALO_PARTNERS_WEBHOOK_SECRET;
const MYFI_IDP_WEBHOOK_SECRET = process.env.MYFI_IDP_WEBHOOK_SECRET;
const MANTLE_API_URL = process.env.MANTLE_API_URL;
const MANTLE_IDP_WEBHOOK_SECRET = process.env.MANTLE_IDP_WEBHOOK_SECRET;
// Mantle ledger events (mantle.invoice/payment/credit/quote.*) to MyFi's
// /api/webhooks/mantle; must equal myfi-api's MANTLE_WEBHOOK_SECRET
const MYFI_MANTLE_WEBHOOK_SECRET = process.env.MYFI_MANTLE_WEBHOOK_SECRET;
// auth webhooks
const AUTH_WEBHOOK_SECRET = process.env.AUTH_WEBHOOK_SECRET;
// IDP webhooks
const IDP_WEBHOOK_SECRET = process.env.IDP_WEBHOOK_SECRET;
// Inbound email webhook (Resend)
const EMAIL_WEBHOOK_SECRET = process.env.EMAIL_WEBHOOK_SECRET;
// OAuth provider credentials
const GITHUB_OAUTH_CLIENT_ID = process.env.GITHUB_OAUTH_CLIENT_ID;
const GITHUB_OAUTH_CLIENT_SECRET = process.env.GITHUB_OAUTH_CLIENT_SECRET;
const DISCORD_OAUTH_CLIENT_ID = process.env.DISCORD_OAUTH_CLIENT_ID;
const DISCORD_OAUTH_CLIENT_SECRET = process.env.DISCORD_OAUTH_CLIENT_SECRET;
const SLACK_OAUTH_CLIENT_ID = process.env.SLACK_OAUTH_CLIENT_ID;
const SLACK_OAUTH_CLIENT_SECRET = process.env.SLACK_OAUTH_CLIENT_SECRET;
const GOOGLE_OAUTH_CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID;
const GOOGLE_OAUTH_CLIENT_SECRET = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
// Public URL for OAuth callbacks
const VORTEX_PUBLIC_URL = process.env.VORTEX_PUBLIC_URL;
// Hatchet workflow engine
const HATCHET_CLIENT_TOKEN = process.env.HATCHET_CLIENT_TOKEN;
// Temporal workflow engine
const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS;
const TEMPORAL_NAMESPACE = process.env.TEMPORAL_NAMESPACE;
const TEMPORAL_TASK_QUEUE = process.env.TEMPORAL_TASK_QUEUE;
// Plugin storage (S3-compatible)
const PLUGIN_STORAGE_BUCKET = process.env.PLUGIN_STORAGE_BUCKET;
const PLUGIN_STORAGE_BASE_URL = process.env.PLUGIN_STORAGE_BASE_URL;
// Internal API secret (shared with edge worker)
const INTERNAL_API_SECRET = process.env.INTERNAL_API_SECRET;
// The internal secret being rotated out, still accepted (never sent) until
// every service runs with the new INTERNAL_API_SECRET. Unset outside a rotation
const INTERNAL_API_SECRET_PREVIOUS = process.env.INTERNAL_API_SECRET_PREVIOUS;
// Email suppression lookup: the only key POST /api/v1/email-suppressions/check
// accepts. The worker sends it (as VORTEX_API_KEY) from the fractal-email-send
// workflow; it authorizes nothing else, unlike INTERNAL_API_SECRET
const EMAIL_SUPPRESSION_LOOKUP_KEY = process.env.EMAIL_SUPPRESSION_LOOKUP_KEY;
// Worker URL (for proxying execute-step)
const WORKER_URL = process.env.WORKER_URL;

// These module-init computed exports read `process.env` directly rather than
// the destructured consts above. `bun build` bundles server.ts + instrumentation.ts
// together and can order this module's destructuring after another module that
// consumes these exports at its own init, putting the destructured consts in the
// temporal dead zone (`ReferenceError: PROTECT_ROUTES is not defined`). Reading
// the always-available `process.env` global sidesteps that ordering entirely.
export const isDevEnv = process.env.NODE_ENV === "development";
export const isProdEnv = process.env.NODE_ENV === "production";

/** Log level threshold (default: "debug" in dev, "info" in production) */
export const LOG_LEVEL = process.env.LOG_LEVEL ?? (isDevEnv ? "debug" : "info");
export const protectRoutes = isProdEnv || process.env.PROTECT_ROUTES === "true";
export const isAuthzEnabled = !!process.env.AUTHZ_API_URL;

/**
 * Single-owner self-host mode. When enabled, Vortex runs for one operator who
 * owns everything: there is no external Gatekeeper to verify tokens against and
 * no Warden PDP to consult, so authentication resolves to a fixed owner
 * principal and authorization grants. Opt-in and explicit (never inferred from
 * a missing URL) so it can never silently activate on a misconfigured hosted
 * deploy, where an absent PDP must keep failing closed.
 */
export const isSelfHost = process.env.SELF_HOST_MODE === "true";

/** Fixed organization id every request is scoped to in self-host mode */
export const SELF_HOST_ORG_ID = "self-host";
/** Fixed owner user id (uuid) seeded on boot in self-host mode */
export const SELF_HOST_OWNER_USER_ID = "00000000-0000-0000-0000-00000000c0de";
/** Fixed owner identity-provider id (uuid) for the seeded owner */
export const SELF_HOST_OWNER_IDP_ID = "00000000-0000-0000-0000-00000000f00d";
/** Display name for the self-host owner principal */
export const SELF_HOST_OWNER_NAME = "owner";
/** Email for the seeded self-host owner (unique, notNull) */
export const SELF_HOST_OWNER_EMAIL = "owner@localhost";

/**
 * Self-host mode and a configured Warden PDP are mutually exclusive. Self-host
 * bypasses authorization entirely, so permitting it alongside a real PDP would
 * let the bypass shadow the hosted deploy's authz. Fail fast at boot when both
 * are set.
 */
export function assertSelfHostAuthzExclusive(
  selfHost: boolean,
  authzApiUrl: string | undefined,
): void {
  if (selfHost && authzApiUrl) {
    throw new Error(
      "SELF_HOST_MODE and AUTHZ_API_URL are mutually exclusive: self-host mode bypasses authorization and must not run alongside a Warden PDP",
    );
  }
}
/**
 * Whether billing is available (Aether integration configured).
 * Used to gate billing-dependent startup validation and features.
 */
export const hasBilling = !!process.env.BILLING_BASE_URL;

/**
 * Assert that a required environment variable is set.
 */
function assertEnv(
  name: string,
  value: string | undefined,
): asserts value is string {
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
}

/**
 * Assert that required environment variables are set in production.
 */
function assertProdEnv(name: string, value: string | undefined): void {
  if (isProdEnv && !value) {
    throw new Error(
      `Missing required environment variable for production: ${name}`,
    );
  }
}

/**
 * Validate required environment variables and emit startup warnings for
 * optional integrations.
 *
 * Called explicitly from runtime entrypoints (e.g. the server bootstrap) rather
 * than at import time, so importing this module has no side effects. This keeps
 * the module import-safe for tests, which can read the exported config without
 * supplying a full production environment.
 */
export function validateEnv(): void {
  // Self-host mode and a Warden PDP can never coexist (the bypass would shadow
  // real authz), so reject the combination before anything else
  assertSelfHostAuthzExclusive(isSelfHost, AUTHZ_API_URL);

  // Validate required environment variables
  assertEnv("DATABASE_URL", DATABASE_URL);
  // Self-host mode verifies no external tokens, so Gatekeeper is not required
  if (!isSelfHost) assertEnv("AUTH_BASE_URL", AUTH_BASE_URL);
  assertEnv("CORS_ALLOWED_ORIGINS", CORS_ALLOWED_ORIGINS);
  assertEnv("HATCHET_CLIENT_TOKEN", HATCHET_CLIENT_TOKEN);

  // Validate production-only requirements
  assertProdEnv("ENCRYPTION_KEY", ENCRYPTION_KEY);
  assertProdEnv("CACHE_URL", CACHE_URL);
  assertProdEnv("INTERNAL_API_SECRET", INTERNAL_API_SECRET);
  // Authorization (Warden PDP) is mandatory in production: `authorize()` fails
  // closed on a missing URL, so a prod deploy without it would deny everything.
  // Self-host mode is the sanctioned exception: it grants by design, so a PDP
  // is neither required nor permitted (see the mutual-exclusion check above)
  if (!isSelfHost) assertProdEnv("AUTHZ_API_URL", AUTHZ_API_URL);

  // Billing-dependent requirements (skip when billing is not configured)
  if (hasBilling) {
    assertProdEnv("VORTEX_PUBLIC_URL", VORTEX_PUBLIC_URL);
    assertProdEnv("EMAIL_WEBHOOK_SECRET", EMAIL_WEBHOOK_SECRET);
  }

  // Startup warnings for optional integrations
  // Production refuses to boot without the key (above); elsewhere target URLs,
  // which can carry webhook credentials, are then stored as given
  if (!ENCRYPTION_KEY)
    console.warn(
      "ENCRYPTION_KEY not set, subscription target URLs stored unencrypted",
    );
  if (isSelfHost)
    console.warn(
      "SELF_HOST_MODE enabled, running as a single owner with authentication and authorization bypassed",
    );
  if (!BILLING_BASE_URL)
    console.warn("BILLING_BASE_URL not set, billing disabled");
  if (!AUTHZ_API_URL && !isSelfHost)
    console.warn(
      "AUTHZ_API_URL not set, authorization checks will fail closed (deny)",
    );
  if (!CACHE_URL)
    console.warn("CACHE_URL not set, distributed caching disabled");
  if (!WORKER_URL)
    console.warn("WORKER_URL not set, step execution proxy disabled");
  if (!PLUGIN_STORAGE_BUCKET)
    console.warn("PLUGIN_STORAGE_BUCKET not set, plugin storage disabled");
  if (!EMAIL_SUPPRESSION_LOOKUP_KEY)
    console.warn(
      "EMAIL_SUPPRESSION_LOOKUP_KEY not set, email suppression lookup disabled",
    );
}

// Export validated variables
export {
  AETHER_IDP_WEBHOOK_SECRET,
  // AI training sample erasure delivery to the Synapse gateway
  AI_SAMPLES_WEBHOOK_SECRET,
  // Hand-registered entitlement receivers
  ARBOR_API_URL,
  ARBOR_BILLING_WEBHOOK_SECRET,
  // Arbor identity delivery (workspace and account deletions, member removals)
  ARBOR_IDP_WEBHOOK_SECRET,
  ASPEN_API_URL,
  ASPEN_DECISION_WEBHOOK_SECRET,
  ASPEN_IDP_WEBHOOK_SECRET,
  // Audit log webhook
  AUDIT_WEBHOOK_SECRET,
  // auth webhooks
  // Account and workspace deletions to Aura
  AURA_API_URL,
  AURA_IDP_WEBHOOK_SECRET,
  AUTHZ_API_URL,
  // Warden service key (for authZ permission checks)
  AUTHZ_SERVICE_KEY,
  // AuthZ sync webhook
  AUTHZ_WEBHOOK_SECRET,
  AUTH_AUDIENCE,
  AUTH_AUDIENCE_MODE,
  AUTH_BASE_URL,
  AUTH_CLIENT_IDS,
  AUTH_DEBUG,
  AUTH_WEBHOOK_SECRET,
  BACKFEED_API_URL,
  BACKFEED_BILLING_WEBHOOK_SECRET,
  BACKFEED_IDP_WEBHOOK_SECRET,
  // Beacon account-deletion delivery
  BEACON_API_URL,
  BEACON_GATEWAY_URL,
  BEACON_IDP_WEBHOOK_SECRET,
  // Bifrost workspace billing + identity delivery
  BIFROST_API_URL,
  BIFROST_BILLING_WEBHOOK_SECRET,
  BIFROST_IDP_WEBHOOK_SECRET,
  // billing
  BILLING_BASE_URL,
  BILLING_SERVICE_API_KEY,
  BILLING_WEBHOOK_SECRET,
  // Blink takedowns from Heimdall
  BLINK_API_URL,
  BLINK_HEIMDALL_WEBHOOK_SECRET,
  // Blink identity delivery (workspace deletions)
  BLINK_IDP_WEBHOOK_SECRET,
  // Account and workspace deletions to Blossom
  BLOSSOM_API_URL,
  BLOSSOM_IDP_WEBHOOK_SECRET,
  CACHE_URL,
  // Account and workspace deletions to Channel
  CHANNEL_API_URL,
  CHANNEL_IDP_WEBHOOK_SECRET,
  // Chronicle audit-log ingest
  CHRONICLE_API_URL,
  CHRONICLE_IDP_WEBHOOK_SECRET,
  CHRONICLE_WEBHOOK_SECRET,
  // omni-api marketing consent source delivery
  CONSENT_SOURCES_WEBHOOK_SECRET,
  CORS_ALLOWED_ORIGINS,
  CRYSTAL_API_URL,
  CRYSTAL_IDP_WEBHOOK_SECRET,
  DATABASE_URL,
  DISCORD_OAUTH_CLIENT_ID,
  DISCORD_OAUTH_CLIENT_SECRET,
  // Email suppression lookup key
  EMAIL_SUPPRESSION_LOOKUP_KEY,
  // Inbound email webhook (Resend)
  EMAIL_WEBHOOK_SECRET,
  ENCRYPTION_KEY,
  // Eyrie account-deletion delivery
  EYRIE_API_URL,
  EYRIE_IDP_WEBHOOK_SECRET,
  FACET_API_URL,
  FACET_IDP_WEBHOOK_SECRET,
  // Account and workspace deletions to Firefly
  FIREFLY_API_URL,
  FIREFLY_IDP_WEBHOOK_SECRET,
  FRACTAL_API_URL,
  FRACTAL_IDP_WEBHOOK_SECRET,
  FRACTAL_OPERATOR_WEBHOOK_SECRET,
  // Fractal operator billing webhook delivery
  FRACTAL_OPERATOR_WEBHOOK_URL,
  // Gaia identity delivery (workspace and account deletions)
  GAIA_API_URL,
  GAIA_IDP_WEBHOOK_SECRET,
  // OAuth provider credentials
  GITHUB_OAUTH_CLIENT_ID,
  GITHUB_OAUTH_CLIENT_SECRET,
  GOOGLE_OAUTH_CLIENT_ID,
  GOOGLE_OAUTH_CLIENT_SECRET,
  GRAPHQL_MAX_COMPLEXITY_COST,
  // Account and workspace deletions to Grove
  GROVE_API_URL,
  GROVE_IDP_WEBHOOK_SECRET,
  HALCYON_API_URL,
  HALCYON_ARBOR_EVENTS_SECRET,
  HALCYON_FORGE_URL,
  HALCYON_IDP_WEBHOOK_SECRET,
  HALO_API_URL,
  HALO_IDP_WEBHOOK_SECRET,
  // Hatchet workflow engine
  HATCHET_CLIENT_TOKEN,
  // Herald verification email delivery
  HERALD_API_URL,
  HERALD_IDP_WEBHOOK_SECRET,
  HOST,
  // IDP webhooks
  IDP_WEBHOOK_SECRET,
  // Internal API secret (shared with edge worker)
  INTERNAL_API_SECRET,
  INTERNAL_API_SECRET_PREVIOUS,
  // Keystone and Fractal workspace teardown delivery
  KEYSTONE_API_URL,
  KEYSTONE_IDP_WEBHOOK_SECRET,
  LAUNCHPAD_API_URL,
  LAUNCHPAD_IDP_WEBHOOK_SECRET,
  // Account and workspace deletions to Lyra
  LYRA_API_URL,
  LYRA_IDP_WEBHOOK_SECRET,
  // Account and workspace deletions to Manifold
  MANIFOLD_API_URL,
  MANIFOLD_IDP_WEBHOOK_SECRET,
  MANTLE_API_URL,
  // Partner codes on Halo orders to Mantle
  MANTLE_HALO_PARTNERS_WEBHOOK_SECRET,
  // Mantle consent withdrawal on Herald unsubscribes
  MANTLE_HERALD_EVENTS_WEBHOOK_SECRET,
  MANTLE_IDP_WEBHOOK_SECRET,
  // Mantle people from Keystone site form messages
  MANTLE_KEYSTONE_EVENTS_WEBHOOK_SECRET,
  // Omni partner program referrals and invoices to Mantle
  MANTLE_OMNI_PARTNERS_WEBHOOK_SECRET,
  // Mantle partner onboarding outcomes from Signet
  MANTLE_SIGNET_WEBHOOK_SECRET,
  // Herald marketing_email opt-out delivery
  MARKETING_CONSENT_WEBHOOK_SECRET,
  // Account and workspace deletions to Mastic
  MASTIC_API_URL,
  MASTIC_IDP_WEBHOOK_SECRET,
  // Moment account-deletion delivery
  MOMENT_API_URL,
  MOMENT_IDP_WEBHOOK_SECRET,
  MYFI_API_URL,
  MYFI_IDP_WEBHOOK_SECRET,
  // Mantle ledger events to MyFi
  MYFI_MANTLE_WEBHOOK_SECRET,
  // Account and workspace deletions to Nano
  NANO_API_URL,
  NANO_IDP_WEBHOOK_SECRET,
  NODE_ENV,
  // omni-api marketing consent source delivery
  OMNI_API_URL,
  // Platform organization (owns built-in event schemas)
  PLATFORM_ORG_ID,
  PLUGIN_STORAGE_BASE_URL,
  // Plugin storage (S3-compatible)
  PLUGIN_STORAGE_BUCKET,
  PORT,
  PRISM_API_URL,
  PRISM_IDP_WEBHOOK_SECRET,
  // Account and workspace deletions to Resonance
  RESONANCE_API_URL,
  RESONANCE_IDP_WEBHOOK_SECRET,
  RUNA_API_URL,
  RUNA_BILLING_WEBHOOK_SECRET,
  RUNA_IDP_WEBHOOK_SECRET,
  // Search bootstrap webhook
  SEARCH_BOOTSTRAP_WEBHOOK_SECRET,
  SIGNET_API_URL,
  SIGNET_IDP_WEBHOOK_SECRET,
  SLACK_OAUTH_CLIENT_ID,
  SLACK_OAUTH_CLIENT_SECRET,
  SYNAPSE_API_URL,
  SYNAPSE_BILLING_WEBHOOK_SECRET,
  SYNAPSE_GATEWAY_URL,
  SYNAPSE_IDP_WEBHOOK_SECRET,
  // Temporal workflow engine
  TEMPORAL_ADDRESS,
  TEMPORAL_NAMESPACE,
  TEMPORAL_TASK_QUEUE,
  // Trellis vault plan delivery
  TRELLIS_API_URL,
  TRELLIS_BILLING_WEBHOOK_SECRET,
  // Account and workspace deletions to Trellis
  TRELLIS_IDP_WEBHOOK_SECRET,
  // Herald verification email delivery
  VERIFICATION_WEBHOOK_SECRET,
  VORTEX_BILLING_WEBHOOK_SECRET,
  // Outbound SSRF guard: internal hosts only the platform org may reach
  VORTEX_INTERNAL_HOST_WHITELIST,
  // Public URL for OAuth callbacks
  VORTEX_PUBLIC_URL,
  // Worker URL (for proxying execute-step)
  WORKER_URL,
};

/**
 * Get OAuth credentials for a provider.
 * Returns null if credentials are not configured.
 */
export function getOAuthCredentials(
  provider: string,
): { clientId: string; clientSecret: string } | null {
  const credentials: Record<
    string,
    { clientId?: string; clientSecret?: string }
  > = {
    github: {
      clientId: GITHUB_OAUTH_CLIENT_ID,
      clientSecret: GITHUB_OAUTH_CLIENT_SECRET,
    },
    discord: {
      clientId: DISCORD_OAUTH_CLIENT_ID,
      clientSecret: DISCORD_OAUTH_CLIENT_SECRET,
    },
    slack: {
      clientId: SLACK_OAUTH_CLIENT_ID,
      clientSecret: SLACK_OAUTH_CLIENT_SECRET,
    },
    google: {
      clientId: GOOGLE_OAUTH_CLIENT_ID,
      clientSecret: GOOGLE_OAUTH_CLIENT_SECRET,
    },
  };

  const creds = credentials[provider];
  if (!creds?.clientId || !creds?.clientSecret) {
    return null;
  }

  return { clientId: creds.clientId, clientSecret: creds.clientSecret };
}
