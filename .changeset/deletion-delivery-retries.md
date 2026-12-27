---
"@omnidotdev/vortex-api": patch
---

Account and workspace deletion events are now retried for about a day instead of 30 seconds, starting a few seconds after a failure. A product that is down for hours still deletes what it should.
