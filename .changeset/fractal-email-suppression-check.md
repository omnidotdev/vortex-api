---
"@omnidotdev/vortex-api": patch
---

Fractal notification emails now skip addresses on the Vortex email suppression list. The check never ran before: it asked for a GraphQL field that does not exist, at a URL with no route, without a key, and read every failed answer as "not suppressed". It now asks a new lookup, `POST /api/v1/email-suppressions/check`, which accepts only its own key (`EMAIL_SUPPRESSION_LOOKUP_KEY`, sent by the worker as `VORTEX_API_KEY`). A lookup that keeps failing sends nothing and fails the run instead of emailing every recipient; with no key configured the check is off and Herald's own suppressions still apply.
