---
"@omnidotdev/vortex-api": minor
---

Encrypt subscription target URLs at rest and return them masked

A target URL can be a credential (chat incoming webhooks carry their token in the URL), so Vortex now stores it encrypted with `ENCRYPTION_KEY` and only the delivery path decrypts it. Subscription reads (`GET /api/v1/subscriptions`, `GET /api/v1/subscriptions/:id`, and the create and update responses) return `targetHint`, a masked form such as `hooks.slack.com/...a1B2`, instead of `targetUrl`. `targetUrl` is still accepted on create and update. Existing subscriptions are encrypted at boot and keep delivering. GraphQL no longer exposes `targetUrl` or `hmacSecret` on event subscriptions, and `createEventSubscription` is removed: create subscriptions through the REST API, which validates the target.
