---
"@omnidotdev/vortex-api": patch
---

Workspace permission changes Vortex had queued from before Gatekeeper took over workspace roles are now closed out at startup. If Vortex is ever rolled back to an older version, it will not replay those old changes over newer ones
