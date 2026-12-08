# Setting up the connector in Shopify

Checked against Shopify's developer documentation on 2026-12-08 (API version 2026-10).
Shopify no longer lets you create custom apps from the store admin; new ones are made
in the **Dev Dashboard**.

## 1. Create the app (about 10 minutes)

1. Go to https://dev.shopify.com/dashboard/ and sign in with the account that owns your store.
2. Click **Apps → Create app**. Name it `Novexco Sync`.
3. Create a **version** of the app and choose these access scopes, and nothing else:
   - `read_products`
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

## 5. What happens next

The connector needs somewhere to run (a small hosted server). That and the management
screen are the next build step. Until then it can only be run by a developer from the
command line:

```
node src/cli.js check      # read-only: tests both connections
node src/cli.js preview    # dry run: shows what would change
node src/cli.js apply <runId> --approved-by "Your name"   # only after dry run is turned off
```
