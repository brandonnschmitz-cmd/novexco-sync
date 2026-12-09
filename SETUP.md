# Setting up the connector in Shopify

Checked against Shopify's developer documentation on 2026-12-08 (API version 2026-10).
Shopify no longer lets you create custom apps from the store admin; new ones are made
in the **Dev Dashboard**.

## 1. Create the app (about 10 minutes)

1. Go to https://dev.shopify.com/dashboard/ and sign in with the account that owns your store.
2. Click **Apps → Create app**. Name it `Novexco Sync`.
3. Create a **version** of the app and choose these access scopes, and nothing else:
   - `read_products`
   - `write_products` (so “Add products” can create drafts and update the fields you allow, and so
     approved price/cost changes can be written)
   - `read_locations`
   - `read_inventory`
   - `write_inventory`
4. Click **Release**.
5. Click **Install app** and choose your store. Approve.
   - If you later see `shop_not_permitted`, the store isn't in the same Dev Dashboard
     organization as the app. Check **Dev Dashboard → Dev stores / Stores**.

## 2. Get the app's two keys (do not paste them anywhere but the hosting settings)

In the app, open **Settings**. You'll see a **Client ID** and **Client secret**.
Leave them there for now. They go into the hosting provider's secret settings in a later
step, never into chat, email, a document, or GitHub.

## 3. Create the supplier location

Shopify admin → **Settings → Locations → Add location**:
- Name: `Novexco (supplier)` (exactly)
- Untick **Fulfil online orders from this location** for now. Your team ships
  from your own store, and this location only tells checkout what Novexco can supply.
  We'll confirm the right setting before going live.

## 4. Choose the products

For each Novexco product you want synced:
1. Make sure the variant's **SKU** is the Novexco product code.
2. Make sure **Track quantity** is on.
3. Make sure the product is stocked at **Novexco (supplier)** (Inventory section → locations).
4. Add the tag **`supplier-novexco`**.

Start with 5–10 products only.

## 5. Put the connector online (Render, about 20 minutes)

Render hosts the connector and its management screen. Expected cost: about US$7/month
for an always-on "Starter" service plus a few cents for a 1 GB disk (check Render's
pricing page when you sign up; prices weren't checked from the build session).

1. Sign up at render.com (log in with GitHub is easiest) and allow Render to see the
   `novexco-sync` repository only.
2. **New → Blueprint**, pick `novexco-sync`. Render reads `render.yaml` and proposes one
   web service with a disk.
3. Render asks for the secret values. Type each one into Render (never chat, email or GitHub):
   - `ADMIN_PASSWORD`: a new passphrase of at least 16 characters, only for this screen.
     Keep it in your password manager.
   - `SHOPIFY_SHOP`: your store's address before `.myshopify.com`.
   - `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`: from the Dev Dashboard app (step 2).
   - `NOVEXCO_BASE_URL`: `https://nvx-p-dpo-api.azure-api.net/qa` for the test (QA) system.
     (Checked 2026-12-09: this address works over https.) Use the production address
     instead once Novexco gives it.
   - `NOVEXCO_SUBSCRIPTION_KEY`, `NOVEXCO_CUSTOMER`, `NOVEXCO_PASSWORD`: the **new**
     credentials from Novexco.
   - `NOVEXCO_SOLDTO`, `NOVEXCO_BANNERNUMBER`: leave blank unless Novexco gives values.
4. Click **Apply**. When it says "Live", open the `…onrender.com` address and log in.

## 6. Adding products

Management screen → **Add products**: download the template, fill one row per product, save as CSV,
upload, check the preview, approve. **Leave the price column blank** and the price is worked out from
Novexco's cost with your pricing rule (40% margin; 15% markup for rows tagged `ink-toner`). The cost
column can be blank too: Novexco's cost is used. A product Novexco can't price is listed as an error,
never given a guessed price. New products are created as **drafts** with SKU, tracking, tag and
location set. Products already in Shopify are left alone unless you tick fields under
Settings → **Supplier-controlled fields**. When the e-content feed details arrive it will feed the same import.

## 7. Prices and costs

Settings → **Pricing**. It starts as **Nothing**, so no price or cost is touched until you choose.
- **Cost per item only**: Novexco's price to you goes into Shopify's “Cost per item” (customers never see it).
- **Cost per item and selling price**: also sets your selling price from cost with your rule
  (markup or margin %), rounding (e.g. up to .99) and a minimum margin. Prices are only changed once you set a percent.
- Your rule is already filled in: **40% profit margin, rounded up to .99, never below 40%**
  (so prices land at 40% or a little above, e.g. cost $10.00 → $16.99). Novexco paper uses this rule too.
- **Ink and toner**: tag those products `ink-toner` in Shopify. Existing ink/toner prices are left alone
  (you match Staples; cost still updates). **New** ink/toner added through Add products starts at a
  **15% markup** (about 13% margin). Change either under “Different rules for some products”.
- **Paper from your other supplier** (Polar Plus, $75.99): don't give it the `supplier-novexco` tag;
  the connector then never touches it.
- Alberta's eco-fee is added to cost by default (Novexco charges it per province).
- Products page: give any product a **fixed price**, or **don't change price**.
- Every price and cost change appears in the preview as old → new and waits for your approval.
  Automatic updates only include prices after you've approved one price update by hand, and never a change bigger
  than your limit (25% by default).

## 8. First test (do this together with Claude)

1. Settings: leave **Dry run** ticked. Calgary only. Schedule off. Pricing: **Cost per item only** to start.
2. Overview → **Check Novexco now**. Read the preview: changes, held items, things to check.
3. Fix anything under "To check in Shopify".
4. When the preview looks right: Settings → untick Dry run → Save. Open the preview again,
   build a fresh one, tick the box, type your name, **Approve and write to Shopify**.
5. Check those products in Shopify and the Change log.
6. Only after a few good runs: turn on the schedule, and later automatic updates.

To stop everything at any time: Overview → **Pause all syncing**, or tick Dry run.
