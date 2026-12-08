---
"@omnidotdev/vortex-api": patch
---

Fix lists failing to load with a query cost error when `GRAPHQL_MAX_COMPLEXITY_COST` is unset. The limit now falls back to one sized to the app's largest query instead of a much lower default
