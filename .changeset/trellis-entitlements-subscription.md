---
"@omnidotdev/vortex-api": patch
---

Seed the `trellis-entitlements` event subscription at boot, delivering `aether.entitlement.*` to Trellis's `/webhooks/entitlements` signed with `TRELLIS_BILLING_WEBHOOK_SECRET` (must equal trellis-api's `BILLING_WEBHOOK_SECRET`), so Trellis plan changes are delivered instead of failing signature checks. Seeded only when `TRELLIS_API_URL` and the secret are both set
