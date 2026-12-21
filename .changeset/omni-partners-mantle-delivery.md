---
"@omnidotdev/vortex-api": minor
---

Partner referrals and paid or refunded Omni invoices are now delivered to mantle-api when `MANTLE_API_URL` and `MANTLE_OMNI_PARTNERS_WEBHOOK_SECRET` are set, so Omni's partner program can credit its partners. The `gatekeeper.user.referred` event now has a registered schema.
