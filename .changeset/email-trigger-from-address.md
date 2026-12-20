---
"@omnidotdev/vortex-api": patch
---

An email trigger's `from` filter now matches the sender's address, so `*@example.com` also matches a sender written as `Example <billing@example.com>`.
