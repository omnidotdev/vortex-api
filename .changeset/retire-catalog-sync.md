---
"@omnidotdev/vortex-api": patch
---

The `catalog-sync` system cron workflow is retired: on startup the API deletes it from the platform workspace, along with its run history. It failed every day without running a step, and its stored definition held the API's internal service secret. No seeded workflow definition stores a credential now; the integration catalog is still regenerated from the worker's installed integrations with `bun catalog:generate` in vortex-worker.
