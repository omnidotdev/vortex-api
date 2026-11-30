---
"@omnidotdev/vortex-api": patch
---

Fix plan limit checks failing when billing returns numeric limits, which made registering a new event schema (and other limit-checked creates) return an error
