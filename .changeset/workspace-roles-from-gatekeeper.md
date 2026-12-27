---
"@omnidotdev/vortex-api": patch
---

Vortex no longer changes workspace permissions in the shared authorization service; Gatekeeper alone grants and removes them. Before, Vortex also wrote them from its own copy of memberships, so a late or repeated membership notice, or the daily repair run, could give back access Gatekeeper had already removed, in every Omni product. Vortex still keeps its own membership list and per-workflow access up to date. The daily `authz-reconcile` run now only reports differences and changes nothing, and the `bun authz:reconcile` script is removed
