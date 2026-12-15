---
"@omnidotdev/vortex-api": patch
---

Someone removed from a workspace no longer gets its Vortex access back for a few seconds afterward. Sign-in details checked just before the removal are briefly reused, and they used to put the removed membership back. Vortex now remembers when each membership ended and ignores sign-in details checked before then
