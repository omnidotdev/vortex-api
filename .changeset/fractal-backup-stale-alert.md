---
"@omnidotdev/vortex-api": patch
---

`fractal-staff-alert-send` now emails Omni staff when the Fractal operator raises `fractal.backup.stale` (a backup policy missed two scheduled backups since its last successful one, so its schedule stopped without any backup failing). The alert renders through Fractal's `backup-stale` template, links the service page for staff in its workspace, and draws from its own five Herald slots per recipient a UTC day, so a policy that stays stalled is emailed once a day and a day of failed backups never crowds it out. The customer `fractal-email-send` route excludes the new type, and its event schema is registered. A failed backup's alert also passes on the operator's user-safe `message` (why it failed)
