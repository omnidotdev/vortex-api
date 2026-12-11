---
"@omnidotdev/vortex-api": minor
---

Narrow a subscription with a condition

Subscriptions accept an optional `condition`, a CEL expression over the event envelope (`event.*`, e.g. `event.data.organizationId == "..."`). An event is delivered only when the type and source patterns match and the condition is true; a condition that does not parse is refused with a 400, and one that fails to evaluate matches nothing. Redelivery honors the condition too. Subscriptions created with the internal service key are no longer held to the platform organization's Vortex subscription limit, since first-party products enforce their own caps. Subscription logs now record the target host instead of the full target URL.
