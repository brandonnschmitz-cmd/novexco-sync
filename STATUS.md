# Novexco → Shopify sync: status

Labels: **Tested (sample data)** = passes automated tests using Novexco's published
sample XML and made-up XML that follows the documented fields. Nothing here has
run against Novexco's real system or touched Shopify.

| Part | File | Status |
|---|---|---|
| Inventory request builder (SOAP `Z_SD_INVENTORY_RFC`) | `src/novexco/request.js` | Tested (sample data) |
| Inventory response reader | `src/novexco/response.js` | Tested (sample data) |
| Stock rules (Calgary only, hold-on-doubt) | `src/stock/rules.js` | Tested (sample data); defaults await owner approval |
| Rate limiter (35/min, Novexco max 40) | `src/ratelimit.js` | Tested |
| Novexco client (https only, retries, pages, batches) | `src/novexco/client.js` | Tested with a fake network only |
| SKU ↔ Shopify mapping, database, change log | — | Not started |
| Pricing engine | — | Not started |
| Shopify GraphQL writes | — | Not started (Shopify docs must be verified first) |
| Management screen, schedules, pause | — | Not started |

## Assumptions still to confirm with Novexco
- `https://` works (docs show `http://`; the client refuses http).
- Production address (docs show `/qa/`).
- Whether a `SOAPAction` header is required (not in the docs; none sent).
- `LANGUAGE` is not in the sample request, so it is not sent.
- Max `TAKE` and max product codes per request (50 used for both).
- `TOTAL`/`MESSAGE` appear in the field list but not the sample response; both handled.
- Empty `QUANTITY`: held, not zeroed, until Novexco confirms meaning.
- `PRODUCT_STATUS` code meanings; `WEIGHT` unit.
