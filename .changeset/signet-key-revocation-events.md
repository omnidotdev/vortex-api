---
"@omnidotdev/vortex-api": patch
---

Deliver `gatekeeper.member.removed` and `gatekeeper.user.deleted` to Signet's `/webhooks/idp` (`signet-idp-member-removed`, `signet-idp-user-deleted`), so a person's Signet API keys are revoked when they leave a workspace or delete their account
