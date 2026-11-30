---
"@omnidotdev/vortex-api": patch
---

Fractal notification emails now skip addresses on the Vortex email suppression list. The check never ran before: it asked for a GraphQL field that does not exist, at a URL with no route, without a key, and read every failed answer as "not suppressed". It now asks a new lookup, `POST /api/v1/email-suppressions/check`, which accepts only its own key (`EMAIL_SUPPRESSION_LOOKUP_KEY`, sent by the worker as `VORTEX_API_KEY`) and checks that key before it reads the request. A lookup that cannot complete is retried for up to 30 seconds, which rides out a restart or rollout; if it still has no answer, the email is sent anyway, since Herald refuses the addresses it suppresses on every send, and the run records the check as unavailable. With no key configured the check is off. Recipients with no address, or one over 320 characters, are skipped.
