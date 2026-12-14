---
"@omnidotdev/vortex-api": minor
---

Seed the Bifrost market pulse as a monthly platform cron workflow (the 1st at 9am Chicago time). Its step names the run with a fresh key and follows the long-running job to its end, posting every 15 seconds for up to 25 minutes, and fails the run with the job's own reason when it reports a failure.
