---
"@omnidotdev/vortex-api": patch
---

Webhook delivery records are now indexed by subscription and event, so the worker can cheaply check whether an event was already delivered to a subscription before delivering it again on a retry.
