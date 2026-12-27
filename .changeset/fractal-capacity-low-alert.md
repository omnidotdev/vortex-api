---
"@omnidotdev/vortex-api": patch
---

`fractal-staff-alert-send` now emails Omni staff when the Fractal operator raises `fractal.capacity.low`: a node pool is low on room for databases, volumes, and game servers, or full, so new ones wait. The alert renders through Fractal's `capacity-low` template and names the pool, its level, and the numbers behind it. Each recipient gets at most one email per pool and level a UTC day, so a pool going from low to full is emailed at once and a pool that stays full is emailed once a day. It belongs to no workspace, so it links no dashboard page. The customer `fractal-email-send` route excludes the new type, and its event schema is registered
