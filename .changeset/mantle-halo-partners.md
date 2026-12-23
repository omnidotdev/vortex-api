---
"@omnidotdev/vortex-api": patch
---

Confirmed orders with a discount code, cancelled orders and refunds from Halo are now delivered to Mantle when `MANTLE_HALO_PARTNERS_WEBHOOK_SECRET` is set, so partner programs selling on Halo credit the partner whose code an order used, on just the items the code covers. Mantle receives the order, the code, the amounts and each item's product, quantity and discount only, never the buyer's details.
