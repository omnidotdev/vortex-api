---
"@omnidotdev/vortex-api": patch
---

Inbound email now only starts workflows whose trigger names the recipient address, deleting a plugin no longer removes a file another workspace still uses, and an integration connection can only be finished in the browser that started it. Connections now start only from `POST /api/v1/oauth/:provider/authorize-url`, since the redirecting `GET /api/v1/oauth/:provider/authorize` is removed.
