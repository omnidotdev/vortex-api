---
"@omnidotdev/vortex-api": patch
---

A `gatekeeper.member.removed` event that arrives after the membership was confirmed again (the member signed in, or rejoined and was synced, after they were removed) no longer drops that membership, its per-workflow grants, or its access. Only a membership last synced before the removal is dropped, so a late or redelivered removal can no longer undo a rejoin.
