---
"@omnidotdev/vortex-api": minor
---

Deliver Gatekeeper's `user.deleted` to Crystal and Halo as well as their workspace deletions, so a deleted account's sponsorships and store subscriptions are canceled instead of left charging. Seeded alongside each product's `organization.deleted` subscription, with the same URL and secret
