---
"@omnidotdev/vortex-api": patch
---

Workspace access for signed-in requests now follows Gatekeeper's live membership list on every request, for the REST API and GraphQL alike. A workspace you were removed from no longer stays reachable when the removal notice never reached Vortex, and event publishing checks the same live list. When Gatekeeper sends no membership list, only memberships confirmed within the last day count.
