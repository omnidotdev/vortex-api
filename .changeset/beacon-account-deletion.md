---
"@omnidotdev/vortex-api": minor
---

Deliver Gatekeeper's `user.deleted` to the Beacon gateway (`/api/webhooks/idp`, signed `x-idp-signature`), which deletes the account's chat history, memories, and settings. Seeded when `BEACON_GATEWAY_URL` and `BEACON_IDP_WEBHOOK_SECRET` are set
