---
"@omnidotdev/vortex-api": minor
---

Seed a `fractal-staff-alert-send` workflow that emails Omni staff (the platform workspace's owners and admins, from Gatekeeper) when the Fractal operator raises `fractal.project.deletion_held` or `fractal.backup.failed`. Each alert renders through Fractal's email renderer (`project-deletion-held`, `backup-failed`), links the project's or service's dashboard page, and sends through Herald, which writes the plain-text part. The Herald idempotency key covers the alert's day (a held deletion's hold day, or a service's UTC day for a failed backup), so retries, operator restarts, and repeated failures send each recipient at most one email a day. The customer `fractal-email-send` route now excludes both types, so a workspace never receives a staff alert, and both event schemas are registered
