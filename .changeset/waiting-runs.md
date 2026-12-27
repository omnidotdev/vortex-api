---
"@omnidotdev/vortex-api": patch
---

A run waiting on a collect step can now be cancelled. A run still waiting well after its collect step timed out is now marked failed instead of waiting forever.
