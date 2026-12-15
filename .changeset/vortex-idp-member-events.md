---
"@omnidotdev/vortex-api": patch
---

Vortex now subscribes itself to `gatekeeper.member.removed` and `gatekeeper.member.role_changed`, seeded at startup as `vortex-idp-member-removed` and `vortex-idp-member-role-changed` when `VORTEX_PUBLIC_URL` and `IDP_WEBHOOK_SECRET` are set. A member removed from a workspace loses their Vortex membership and per-workflow grants there right away, and a role change shows up straight away, instead of waiting for the member's next sign-in. A new shared `MEMBER_EVENT_TRANSFORM` carries the roles a membership event names and the time it happened.
