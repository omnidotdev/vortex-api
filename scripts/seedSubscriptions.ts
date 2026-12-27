#!/usr/bin/env bun
/**
 * Seed Event Subscriptions
 *
 * Registers webhook subscriptions so that events routed through Vortex
 * are delivered as HMAC-signed HTTP POSTs to consumer service endpoints.
 *
 * Usage:
 *   VORTEX_API_URL=https://api.vortex.omni.dev \
 *   VORTEX_API_KEY=<key> \
 *   bun run scripts/seedSubscriptions.ts
 */

const {
  VORTEX_API_URL = "http://localhost:4100",
  VORTEX_API_KEY,
  // IDP webhook secrets, sourced from env rather than hardcoded (each must match
  // the consumer service's IDP_WEBHOOK_SECRET). Their subscription is skipped
  // when the secret is unset
  HERALD_IDP_WEBHOOK_SECRET,
  WARDEN_IDP_WEBHOOK_SECRET,
  VORTEX_IDP_WEBHOOK_SECRET,
  // Consumer webhook secrets (each must match the target service's own webhook
  // secret). Sourced from env rather than hardcoded; a subscription whose secret
  // is unset is skipped, so a local run without prod secrets is a no-op
  HALO_CATALOG_WEBHOOK_SECRET,
} = process.env;

if (!VORTEX_API_KEY) {
  console.error("VORTEX_API_KEY is required");
  process.exit(1);
}

/**
 * JSONata transform: Gatekeeper organization.updated → the flat shape the
 * consumer /idp receivers dispatch on. The default identity transform delivers
 * only event.data (no `eventType`), so inject it explicitly here.
 */
const orgUpdatedTransform = `{
  "eventType": "organization.updated",
  "organizationId": organizationId,
  "name": name,
  "slug": slug,
  "logo": logo,
  "banner": banner,
  "organizationType": organizationType,
  "timestamp": $now()
}`;

type SubscriptionSeed = {
  name: string;
  typePattern: string;
  targetUrl: string;
  signatureHeader: string;
  hmacSecret: string;
  sourcePattern?: string;
  transform?: string;
  payloadMode?: "data" | "envelope";
};

const rawSubscriptions: Array<
  Omit<SubscriptionSeed, "hmacSecret"> & { hmacSecret: string | undefined }
> = [
  // Entitlement subscriptions (Aether to consumers) are seeded at boot by
  // vortex-api (trellisSubscriptions and seedEntitlementSubscriptions in
  // src/lib/db/seeds/eventSubscriptions.seed.ts), in envelope mode; this
  // script used to register them in data mode, which left them without the
  // eventType their receivers dispatch on

  // IDP subscriptions (Gatekeeper → consumers)

  // Arbor IDP subscriptions (arbor-idp-org-deleted, arbor-idp-member-removed,
  // arbor-idp-user-deleted) are seeded at boot by vortex-api
  // (arborSubscriptions in src/lib/db/seeds/eventSubscriptions.seed.ts)

  // Runa, Backfeed and Synapse IDP subscriptions (<product>-idp-org-deleted,
  // <product>-idp-user-deleted, and runa-idp-member-events) are seeded at boot
  // by vortex-api (identityDeletionSubscriptions and runaSubscriptions in
  // src/lib/db/seeds/eventSubscriptions.seed.ts)

  // MyFi subscriptions (Mantle to MyFi) are seeded at boot by vortex-api
  // (myfiMantleSubscriptions in src/lib/db/seeds/eventSubscriptions.seed.ts)

  // Halo catalog projection (Mantle → Halo)
  // envelope mode: Halo's /catalog-sync reads { type, data } to dispatch
  // created/updated/deleted. hmacSecret MUST equal halo-api's
  // CATALOG_WEBHOOK_SECRET env (signed with x-catalog-signature, hex SHA-256).
  {
    name: "halo-catalog-sync",
    typePattern: "mantle.product.*",
    sourcePattern: "omni.mantle",
    targetUrl: "https://api.halo.omni.dev/webhooks/catalog-sync",
    signatureHeader: "x-catalog-signature",
    hmacSecret: HALO_CATALOG_WEBHOOK_SECRET,
    payloadMode: "envelope",
  },

];

// Drop any subscription whose secret is unset (mirrors the IDP block below), so
// a run without the full set of prod secrets registers only what it can sign
const subscriptions: SubscriptionSeed[] = rawSubscriptions.filter(
  (sub): sub is SubscriptionSeed => {
    if (!sub.hmacSecret) {
      console.warn(`${sub.name} webhook secret not set, skipping`);
      return false;
    }
    return true;
  },
);

// Org-identity reconcile subscriptions (Gatekeeper organization.updated ->
// herald/warden). Secrets come from env; skip when unset so a local run without
// prod secrets does not register a subscription with an empty secret.
if (HERALD_IDP_WEBHOOK_SECRET) {
  subscriptions.push({
    name: "herald-idp-org-updated",
    typePattern: "gatekeeper.organization.updated",
    targetUrl: "https://api.herald.omni.dev/webhooks/idp",
    signatureHeader: "x-idp-signature",
    hmacSecret: HERALD_IDP_WEBHOOK_SECRET,
    transform: orgUpdatedTransform,
  });
} else {
  console.warn(
    "HERALD_IDP_WEBHOOK_SECRET not set, skipping herald-idp-org-updated",
  );
}

if (WARDEN_IDP_WEBHOOK_SECRET) {
  subscriptions.push({
    name: "warden-idp-org-updated",
    typePattern: "gatekeeper.organization.updated",
    targetUrl: "https://api.access.omni.dev/webhooks/idp",
    signatureHeader: "x-idp-signature",
    hmacSecret: WARDEN_IDP_WEBHOOK_SECRET,
    transform: orgUpdatedTransform,
  });
} else {
  console.warn(
    "WARDEN_IDP_WEBHOOK_SECRET not set, skipping warden-idp-org-updated",
  );
}

if (VORTEX_IDP_WEBHOOK_SECRET) {
  subscriptions.push({
    name: "vortex-idp-org-updated",
    typePattern: "gatekeeper.organization.updated",
    targetUrl: "https://api.vortex.omni.dev/webhooks/idp",
    signatureHeader: "x-idp-signature",
    hmacSecret: VORTEX_IDP_WEBHOOK_SECRET,
    transform: orgUpdatedTransform,
  });
} else {
  console.warn(
    "VORTEX_IDP_WEBHOOK_SECRET not set, skipping vortex-idp-org-updated",
  );
}

// crystal-idp-org-updated is seeded at boot (src/lib/db/seeds/eventSubscriptions.seed.ts,
// crystalOrgUpdatedSubscription), so it is not registered here

let upserted = 0;
let failed = 0;

for (const sub of subscriptions) {
  const response = await fetch(
    `${VORTEX_API_URL}/api/v1/subscriptions/${sub.name}`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: VORTEX_API_KEY,
      },
      body: JSON.stringify(sub),
    },
  );

  if (!response.ok) {
    const body = await response.text();
    console.error(`Failed to upsert ${sub.name}: ${response.status} ${body}`);
    failed++;
  } else {
    const result = (await response.json()) as {
      id: string;
      created: boolean;
      hmacSecret?: string;
    };
    const action = result.created ? "Created" : "Updated";
    console.log(`${action} subscription: ${sub.name} (id: ${result.id})`);
    if (result.created && result.hmacSecret) {
      console.log(`  HMAC secret: ${result.hmacSecret}`);
    }
    console.log(`  → ${sub.targetUrl}`);
    upserted++;
  }
}

console.log(`\nDone: ${upserted} upserted, ${failed} failed`);
