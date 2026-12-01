---
"@omnidotdev/vortex-api": patch
---

Serve featured integration icons from Vortex itself (`/integration-icons/<id>.svg`) instead of third-party icon hosts, fixing the AWS S3 and monday.com icons. Retire the `gatekeeper-user-to-mantle` workflow, which copied every new account into Mantle and had stopped working
