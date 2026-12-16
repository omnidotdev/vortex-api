---
"@omnidotdev/vortex-api": patch
---

Arbor pull request, change, check, and grant-revoked events now reach Halcyon through `halcyon-arbor-*` subscriptions that carry ids only, seeded at startup when `HALCYON_FORGE_URL` and `HALCYON_ARBOR_EVENTS_SECRET` are set. Vortex also registers the `arbor.product_grant.*` and `arbor.verification_check.reported` event schemas.
