---
"@omnidotdev/vortex-api": patch
---

Hardened outbound requests a workspace can aim: HTTP polling triggers and subscription test deliveries now refuse targets on internal or private networks, pin the connection to the checked address, and re-check every redirect, and subscription target validation applies the same address rules.
