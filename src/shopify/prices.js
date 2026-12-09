// Reads and writes selling price and "Cost per item".
// Checked against shopify.dev (Admin GraphQL 2026-10): ProductVariantsBulkInput.price (Money),
// ProductVariantsBulkInput.inventoryItem -> InventoryItemInput.cost ("the currency is the shop's
// default currency"), productVariantsBulkUpdate (write_products). Shop.currencyCode.

import { ShopifyError } from './graphql.js';

export async function shopCurrency(shopify) {
  const data = await shopify.request(`{ shop { currencyCode } }`, {}, { expectedCost: 1 });
  return data.shop.currencyCode;
}

/** Current price and cost for up to 250 variant ids: Map id -> { price, cost, productId }. */
export async function readVariantPrices(shopify, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const data = await shopify.request(
      `query($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id price product { id } inventoryItem { unitCost { amount } } } } }`,
      { ids: ids.slice(i, i + 100) }, { expectedCost: 120 },
    );
    for (const n of data.nodes) if (n?.id) out.set(n.id, { price: n.price ?? null, cost: n.inventoryItem?.unitCost?.amount ?? null, productId: n.product?.id });
  }
  return out;
}

const UPDATE = `
mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants { id price inventoryItem { unitCost { amount } } }
    userErrors { field message code }
  }
}`;

/** Set price and/or cost on variants of ONE product. Absolute values, so safe to repeat. */
export async function setVariantPrices(shopify, productId, items) {
  const variants = items.map((it) => {
    const v = { id: it.variantId };
    if (it.price !== undefined) v.price = it.price;
    if (it.cost !== undefined) v.inventoryItem = { cost: it.cost };
    return v;
  });
  const data = await shopify.request(UPDATE, { productId, variants }, { retrySafe: true, expectedCost: 50 });
  const r = data.productVariantsBulkUpdate;
  if (r.userErrors?.length) throw new ShopifyError('Shopify rejected the price update', { userErrors: r.userErrors });
  return r.productVariants;
}
