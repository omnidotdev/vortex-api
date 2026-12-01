---
"@omnidotdev/vortex-api": minor
---

Seed a `billing-staff-alert-send` workflow that emails Omni staff (the platform workspace's owners and admins) when a product's daily orphan subscription reconciler finds subscriptions still charging with no live account or workspace behind them. Aether, Crystal, and Halo raise `<product>.billing.orphan_subscriptions_found` under their own `omni.*` source; the email lists each flagged subscription (processor ids, status, amount, interval, why it was flagged, and whether it was reported or canceled), says whether the reconciler ran in dry-run or enforce mode, and goes out at most once per recipient, product, and mode a UTC day. The three event schemas are registered, and carry no customer email or name
