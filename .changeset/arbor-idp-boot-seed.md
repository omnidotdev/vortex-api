---
"@omnidotdev/vortex-api": patch
---

Arbor's identity subscriptions are now seeded at startup when `ARBOR_API_URL` and `ARBOR_IDP_WEBHOOK_SECRET` are set, instead of being registered by hand with `scripts/seedSubscriptions.ts`. The existing `arbor-idp-org-deleted` and `arbor-idp-user-deleted` subscriptions are updated in place, and a new `arbor-idp-member-removed` subscription delivers `gatekeeper.member.removed`, so a member who leaves a workspace loses access to its private Arbor repositories right away. `ARBOR_IDP_WEBHOOK_SECRET` must equal arbor-api's `IDP_WEBHOOK_SECRET`. The `gatekeeper.member.removed` event schema is now registered too.
