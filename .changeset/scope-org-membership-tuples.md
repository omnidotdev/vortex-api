---
"@omnidotdev/vortex-api": patch
---

Keep workspace membership changes scoped to the workspace they name

A role change in one workspace no longer changes the member's role in their other workspaces, and removing a member from one workspace no longer drops their other memberships. Removal now revokes every role the member could hold in that workspace, along with their per-workflow grants there, and a per-workflow editor grant only applies while its holder is still a member. Deleting a workspace now revokes its members' access correctly. Vortex no longer re-grants access from its own membership copy, so a removal or demotion made in identity stays in effect, and a retried access change can no longer overwrite a newer one. `bun authz:audit` lists workspace access that does not match current memberships, without changing anything.
