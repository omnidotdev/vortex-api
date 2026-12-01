---
"@omnidotdev/vortex-api": patch
---

Plan changes now reach Arbor, Runa, Backfeed, Synapse and Vortex itself with the event type their receivers act on: their entitlement subscriptions are kept in envelope mode at boot, updated in place so delivery history and each receiver's signing secret are kept.
