---
"@omnidotdev/vortex-api": patch
---

Halo order confirmed and shipped emails now come from the store's own address when the store has a verified sending domain, and from the platform address otherwise. If the store's address is refused, the email is sent from the platform address instead of failing.
