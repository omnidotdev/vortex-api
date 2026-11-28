---
"@omnidotdev/vortex-api": patch
---

Reserve first-party event sources for the platform

Ingesting an event with an `omni.*` source (such as `omni.aether` or `omni.gatekeeper`) now requires a platform credential. A tenant key that sets one, or whose key name would default to one, is refused with a 403. Tenants can still use any source outside the `omni.` namespace.
