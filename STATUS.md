# Novexco → Shopify connector: status

**Novexco side**: tested against Novexco's live QA (test) system on 2026-12-09, stock and prices.
**Shopify side**: tested only against a simulated Shopify. **Nothing has been written to your real store yet.**

| Part | File | Status |
|---|---|---|
| Novexco request builder | `src/novexco/request.js` | **Tested against Novexco's live QA system** (2026-12-09) |
| Novexco response reader | `src/novexco/response.js` | **Tested against live QA replies** |
| Novexco client (https only, 35/min, retries, pages, batches, short/zero-padded codes) | `src/novexco/client.js` | **Tested against live QA** (one run, 4 codes) |
| Stock rules (Calgary only, hold-on-doubt, buffer) | `src/stock/rules.js` | Tested; defaults await owner approval |
| Shopify sign-in (Dev Dashboard app, client credentials, API 2026-10) | `src/shopify/graphql.js` | Tested (simulated Shopify) |
| Shopify rate-limit handling and retries | `src/shopify/graphql.js` | Tested (simulated Shopify) |
| Find tagged products + current stock at "Novexco (supplier)" | `src/shopify/inventory.js` | Tested (simulated Shopify) |
| SKU matching: duplicates, no SKU, untracked, not stocked → flagged | `src/sync/plan.js` | Tested |
| Preview (dry run) | `src/sync/plan.js`, `src/cli.js` | Tested; CLI not run against real systems |
| Apply approved preview (compare-and-swap, idempotency key, batches) | `src/sync/apply.js` | Tested (simulated Shopify) |
| Change log (old/new values) | `src/audit.js` | Tested |
| Settings (dry run ON by default, pause, tag, location) | `src/settings.js` | Tested |
| Management screen: login, overview, preview + approve, products on/off, settings, change log | `src/web/` | Tested (simulated systems, screenshots checked) |
| Login security: 16+ char password, lockout after 5 tries, CSRF, secure cookies, no browser JS | `src/web/auth.js` | Tested |
| Schedule (every 1–24 h), pause, automatic updates with safeguards | `src/scheduler.js`, `src/service.js` | Tested (simulated systems) |
| Hosting (Render blueprint, 1 GB disk) | `render.yaml` | **Untested**: written from Render's format, not yet deployed |
| Product import from spreadsheet: template, checks, preview, create drafts, Novexco stock check | `src/import/`, `src/shopify/products.js` | Tested (simulated Shopify/Novexco, screenshots checked) |
| Supplier-controlled fields for existing products (none by default; skips fields edited after preview) | `src/import/plan.js`, `src/import/apply.js` | Tested (simulated Shopify) |
| E-content feed into the import | — | **Waiting** for delivery details from the provider |
| Novexco GetPrice request/reader (prices, tiers, promo/contract, regional fees, errors) | `src/novexco/price.js` | **Tested against live QA** (2026-12-09, 250 real codes) |
| Cost rules (regular/contract/promo, Alberta eco-fee, hold-on-doubt) | `src/pricing/rules.js` | Tested; live QA prices run through it |
| Selling-price rules (markup or margin, round up, minimum margin, max-change flag, per-product fixed/keep) | `src/pricing/rules.js` | Tested; defaults await owner choice (off until set) |
| Import prices new products from Novexco cost when the price column is blank (ink-toner: 15% markup for new products) | `src/import/plan.js` | Tested |
| Owner's pricing: 40% margin (min 40%), round up to .99; tag groups (ink & toner `ink-toner` = price untouched until a margin is chosen) | `src/pricing/rules.js` | Tested |
| Price preview + approve, writes price and Cost per item, skips anything edited in Shopify since the preview | `src/sync/prices.js`, `src/shopify/prices.js` | Tested (simulated Shopify, screenshots checked) |

## Safety rules in the code
- Dry run is on by default; apply also needs a named approver and a preview under 2 hours old.
- A Novexco failure stops the run; nothing is zeroed.
- Blank, missing, or odd quantities are held and flagged.
- Shopify stock is only overwritten if it still equals what the preview saw (compare-and-swap).
- Never deletes or publishes products. Stock sync never touches titles, descriptions or images.
- Prices and costs: off until you choose. A Novexco price failure changes no prices (stock still runs).
  No price, missing price, 0, wrong currency, unreadable fee or tier → held, never guessed.
  A proposed price under your minimum margin is held. Rounding always goes up.
  A price or cost edited in Shopify after the preview is left alone.
- The import only creates DRAFT products, never sets a price of 0, never changes prices of existing products,
  and only updates fields you've marked supplier-controlled (none by default).
- Shopify permissions: read_products, write_products, read_locations, read_inventory, write_inventory.

## Learned from the live QA system (2026-12-09)
- Codes are SAP material numbers; `133` and `000000000000000133` are the same product. Both forms work as SKUs.
- Quantities look like `24.000 `; negatives use a trailing minus (`8.000-`) and are set to 0 with a flag.
- Status codes seen: `AC` (treated as active), `DF` (flagged; meaning unknown).
- Leaving the product list empty returns the whole catalogue (74,553 items on QA); the connector never does this.
- Undocumented extra field `MRP_CONTROLLER_NAME` is ignored.

## Learned from the live QA pricing system (2026-12-09)
- `/GetPrice` works over https with the same key and account. 250 codes in one call worked.
- Every product returned one price for quantity 1 (SCALE_LEVEL 1.0); no volume tiers, promo or contract prices seen yet.
- Units seen: EA, BTE, and `PAK` (not in Novexco's documented list).
- Fees come as `ZECO-Eco-fees` with English region names (`AB-Alberta`), amounts padded with spaces.
  Docs show French names (`ZECO-Ecofrais`, `QC-Québec`); the connector matches on the two-letter code.
- Undocumented error: "This product has not yet been priced" (held).
- Inventory paging: a TAKE of 400 returned 250 items, so 250 may be the maximum.

## Still to confirm with Novexco
- Production address: Novexco (Eduardo Caballero, 2026-12-14) confirmed /qa/ is for testing only. They will send the production URL and production credentials once development is done. When they arrive, change NOVEXCO_BASE_URL and the three Novexco secrets in Render, then check the paths (/inventory-request, /GetPrice) are the same on production.
- Whether a SOAPAction header is required.
- Max TAKE / codes per request (50 used).
- Meaning of empty QUANTITY, of negative quantities, and of status codes (AC, DF, others); WEIGHT unit.
- Banner code vs SAP material number as the product code.
- Pricing: is NET_PRICE your actual cost (your negotiated price)? Should the Alberta eco-fee be counted in cost?
  Is the price per SCALE_UOM the unit you sell (e.g. PAK, BTE)?
