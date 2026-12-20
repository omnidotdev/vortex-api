---
"@omnidotdev/vortex-api": patch
---

Saving a workflow now fails when a step duration uses a unit other than ms, s, m, or h, such as `1d`, or when a state wait step has no timeout. Before, such a duration quietly ran as 1 second.
