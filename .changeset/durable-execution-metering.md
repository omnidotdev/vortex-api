---
"@omnidotdev/vortex-api": patch
---

Enforce the monthly execution allowance against a durable usage counter

- The monthly execution cap is now counted in a new `usage_counter` table (one row per workspace and UTC month) instead of by counting `workflow_run` rows, so deleting a workflow (which removes its runs) no longer hands the month's usage back. Admission is an atomic, limit-guarded upsert, so concurrent triggers cannot overshoot the cap. Usage starts from zero for the month this ships in.
- Function invocations now count against the same monthly allowance as workflow runs (they were never counted before).
- Function `memoryMb`, `timeoutMs`, and `maxOutputBytes` are clamped to the plan's maximums at registration and again on every invocation (Free 128 MB / 30 s / 1 MB, Pro 512 MB / 120 s / 5 MB, Team 1024 MB / 120 s / 10 MB), and must be positive.
- Entitlements never fail open to unlimited: a workspace with no billing account is on the free tier, an Aether outage keeps the last plan seen (else the free tier), and a missing or unparseable entitlement value resolves to the tier's catalog default.
- Cron and polling triggers refused at the cap now record a "run limit reached" entry in the workflow's run history instead of being skipped silently.
- An S3 webhook delivering several records now counts one execution per record.
