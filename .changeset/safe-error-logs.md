---
"@omnidotdev/vortex-api": patch
---

Server logs and error reports no longer record event payloads, webhook bodies, subscription webhook secrets, workflow definitions, or signed-in users' names and emails when a database query fails. Failures are logged by their message and the database's own error, without the query's parameters.
