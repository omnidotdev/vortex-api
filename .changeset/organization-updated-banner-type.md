---
"@omnidotdev/vortex-api": patch
---

The `gatekeeper.organization.updated` event schema now declares the `banner` and `organizationType` fields Gatekeeper sends, and allows a removed logo or banner to be `null`, so those events validate.

Aether now also receives `gatekeeper.organization.updated`, so a personal workspace that becomes a team has its billing account relabeled as team.
