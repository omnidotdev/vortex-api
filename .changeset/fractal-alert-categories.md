---
"@omnidotdev/vortex-api": minor
---

Fractal notification emails now go to a workspace's owners and admins only, not to every member. Build failure, crash, and memory warning emails are each sent in an unsubscribe category (`fractal.build-failures` for build failures, `fractal.service-alerts` for crashes and memory warnings), so each owner or admin can turn one kind off with a one-click unsubscribe link without losing the rest; someone who unsubscribed is skipped and counted, not treated as a failure. Custom domain warnings stay uncategorized. The email's footer now says which workspace it is about, and failed sends are logged without recipient addresses. The Vortex email suppression check still runs before every send.
