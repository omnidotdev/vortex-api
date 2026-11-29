---
"@omnidotdev/vortex-api": minor
---

Deliver Gatekeeper's `organization.created` to Aether

When `BILLING_BASE_URL` and `AETHER_IDP_WEBHOOK_SECRET` are set, Vortex seeds `aether-idp-organization-created`, delivering `gatekeeper.organization.created` to Aether's `/webhooks/idp` so every new workspace gets its free billing account. The shared identity-event transform now also forwards `organizationType` (`personal` or `team`), which Aether uses to pick an individual or team account.
