---
"@omnidotdev/vortex-api": patch
---

Renaming a workspace no longer makes Vortex treat every member as freshly confirmed. Before, a rename could make Vortex ignore a removal that arrived later, or let a member keep workspace access a day longer when sign-in details were unavailable
