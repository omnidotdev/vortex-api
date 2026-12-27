---
"@omnidotdev/vortex-api": patch
---

The Bifrost reminder digest and market pulse cron workflows now run their job step. They were seeded without the connections between their steps, so each scheduled run stopped after its trigger and still reported success, and no reminder emails went out.
