---
"@omnidotdev/vortex-api": patch
---

Every webhook subscription delivery attempt is now recorded (outcome, HTTP status, attempt number, timings, and error class, never the request body or headers), and operators can queue a redelivery of one event to one subscription.
