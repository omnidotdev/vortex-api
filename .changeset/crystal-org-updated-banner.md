---
"@omnidotdev/vortex-api": patch
---

Deliver workspace banners to Crystal. The `crystal-idp-org-updated` subscription was registered by hand with a transform that predated banners, so a banner set in Gatekeeper never reached Crystal's creator pages. It is now seeded at boot with a transform that carries the workspace's name, slug, logo, banner, and type.
