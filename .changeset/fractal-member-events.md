---
"@omnidotdev/vortex-api": patch
---

Fractal now receives `gatekeeper.member.removed` and `gatekeeper.member.role_changed` alongside workspace deletions, through two new subscriptions, `fractal-idp-member-removed` and `fractal-idp-member-role-changed`. These are seeded at startup, signed with the same `FRACTAL_IDP_WEBHOOK_SECRET`, and delivered to fractal-api's `/webhooks/idp`. A member who leaves a workspace has the Fractal API tokens they made for it revoked straight away. A member who is demoted has the workspace's admin rights taken off their tokens. The `gatekeeper.member.role_changed` event schema is now registered too.
