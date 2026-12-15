---
"@omnidotdev/vortex-api": patch
---

A "member left" notice from Gatekeeper is now dated by when the member actually left, not by when the notice was delivered. A notice that was retried and arrived late no longer looks newer than a rejoin that happened in between, so a member who rejoined a workspace keeps their access. Products that receive these notices through Vortex get the same date in `timestamp`
