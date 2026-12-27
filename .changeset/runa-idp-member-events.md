---
"@omnidotdev/vortex-api": patch
---

Runa's membership event delivery (`runa-idp-member-events`, every `gatekeeper.member.*` event) is now seeded at boot instead of registered by hand, and each delivery is stamped with the time the change happened rather than the time it was delivered. Set `RUNA_API_URL` and `RUNA_IDP_WEBHOOK_SECRET` (equal to runa-api's `IDP_WEBHOOK_SECRET`) to enable it; until both are set, the existing row is left as it is.
