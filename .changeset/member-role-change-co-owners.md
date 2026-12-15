---
"@omnidotdev/vortex-api": patch
---

Making a member an owner of a workspace no longer takes the owner role from the workspace's existing owner: a workspace can have several owners, and a demotion arrives as its own role change. Role changes now also apply in the order they happened, so an older role change delivered late can no longer overwrite a newer role.
