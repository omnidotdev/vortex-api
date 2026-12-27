---
"@omnidotdev/vortex-api": patch
---

Workspace and account deletion subscriptions for Runa, Backfeed and Synapse are now created at startup when they are missing, instead of being registered by hand. Existing subscriptions are left as they are.
