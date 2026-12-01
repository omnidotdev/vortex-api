---
"@omnidotdev/vortex-api": patch
---

Omni staff are now emailed when the Fractal notification worker's email suppression lookup key is refused (401 or 403). The notification still goes out, checked against Herald's own suppressions as before, and the workflow raises a `vortex.email_suppression.key_rejected` event (carrying only the refused status) that the staff alert workflow turns into at most one email per staff recipient a UTC day, naming the two settings and the Secret to check. An outage, rollout, or rate limit (404, 429, 5xx) still raises nothing.
