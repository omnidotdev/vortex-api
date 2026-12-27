---
"@omnidotdev/vortex-api": patch
---

`INTERNAL_API_SECRET` can be rotated without refusing any service: set the optional `INTERNAL_API_SECRET_PREVIOUS` to the value being retired and Vortex accepts both (it only ever sends the current one) until you unset it.
