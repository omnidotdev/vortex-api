---
"@omnidotdev/vortex-api": patch
---

Vortex's saved copy of your workspace memberships is now dated by when Gatekeeper was asked about them, not when Vortex saved them. Before, a membership list answered just before you left a workspace but saved a few seconds later could look newer than your leaving and keep that workspace in Vortex. Saving such a list also no longer overwrites or removes a membership Vortex heard about after the list was fetched
