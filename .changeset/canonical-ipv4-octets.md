---
"@omnidotdev/vortex-api": patch
---

Hosts written in non-canonical IPv4 forms (such as a leading zero) are now judged by the address they actually resolve to, so they can no longer slip past the outbound request guard.
