---
"@omnidotdev/vortex-api": patch
---

Signed-out GraphQL requests are now let through only when the operation that runs asks for nothing but the schema, so another operation in the same request or an operation's name can no longer get a data query past sign-in.
