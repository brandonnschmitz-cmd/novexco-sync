# Novexco → Shopify connector: status

**Tested (sample data / simulated)**: passes automated tests against Novexco's published sample XML,
made-up data that follows the docs, and a simulated Shopify. **Nothing has run against
the real Novexco system or your real store yet.**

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
| Cost sync, pricing rules (markup, rounding, minimum margin, overrides) | — | **Blocked**: needs Novexco pricing data |

## Safety rules in the code
- Dry run is on by default; apply also needs a named approver and a preview under 2 hours old.
- A Novexco failure stops the run; nothing is zeroed.
- Blank, missing, or odd quantities are held and flagged.
- Shopify stock is only overwritten if it still equals what the preview saw (compare-and-swap).
- Never deletes or publishes products. Stock sync never touches prices, titles, descriptions or images.
- The import only creates DRAFT products, never sets a price of 0, never changes prices of existing products,
  and only updates fields you've marked supplier-controlled (none by default).
- Shopify permissions: read_products, write_products, read_locations, read_inventory, write_inventory.

## Learned from the live QA system (2026-12-09)
- Codes are SAP material numbers; `133` and `000000000000000133` are the same product. Both forms work as SKUs.
- Quantities look like `24.000 `; negatives use a trailing minus (`8.000-`) and are set to 0 with a flag.
- Status codes seen: `AC` (treated as active), `DF` (flagged; meaning unknown).
- Leaving the product list empty returns the whole catalogue (74,553 items on QA); the connector never does this.
- Undocumented extra field `MRP_CONTROLLER_NAME` is ignored.

## Still to confirm with Novexco
- Production address (docs show the /qa/ test address). https confirmed working on 2026-12-09.
- Whether a SOAPAction header is required.
- Max TAKE / codes per request (50 used).
- Meaning of empty QUANTITY, of negative quantities, and of status codes (AC, DF, others); WEIGHT unit.
- Banner code vs SAP material number as the product code.
