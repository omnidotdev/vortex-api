---
"@omnidotdev/vortex-api": patch
---

Vortex now accepts only EdDSA-signed sign-in tokens, matching Omni's identity service, and rate limits use the client address the proxy recorded, so they can't be dodged by rewriting forwarded headers.
