// Product lookups and writes for the import.
// Checked against shopify.dev (Admin GraphQL 2026-10): productVariants (search by sku),
// productSet (create; requires write_products), productVariantsBulkUpdate.
// productSet has no idempotency key, so creates are NEVER retried automatically;
// a duplicate is prevented by re-checking the SKU just before each create.

import { ShopifyError } from './graphql.js';

const LOOKUP = `
query($q: String!) {
  productVariants(first: 100, query: $q) {
    nodes {
      id sku
      barcodes(first: 5) { nodes { value } }
      inventoryItem { id unitCost { amount } measurement { weight { unit value } } }
      product {
        id title descriptionHtml status tags
        media(first: 1) { nodes { id } }
        variantsCount { count }
      }
    }
  }
}`;

const quote = (s) => `"${String(s).replace(/["\\]/g, '')}"`;

/** Map of SKU -> list of matching variants (exact, case-sensitive match). */
export async function findVariantsBySku(shopify, skus) {
  const out = new Map(skus.map((s) => [s, []]));
  for (let i = 0; i < skus.length; i += 25) {
    const batch = skus.slice(i, i + 25);
    const q = batch.map((s) => `sku:${quote(s)}`).join(' OR ');
    const data = await shopify.request(LOOKUP, { q }, { expectedCost: 400 });
    for (const v of data.productVariants.nodes) {
      if (out.has(v.sku)) {
        out.get(v.sku).push({
          variantId: v.id,
          productId: v.product.id,
          title: v.product.title,
          descriptionHtml: v.product.descriptionHtml || '',
          status: v.product.status,
          tags: v.product.tags || [],
          hasMedia: (v.product.media?.nodes?.length || 0) > 0,
          variantCount: v.product.variantsCount?.count ?? null,
          barcode: v.barcodes?.nodes?.[0]?.value ?? null,
          inventoryItemId: v.inventoryItem?.id,
          cost: v.inventoryItem?.unitCost?.amount ?? null,
          weight: v.inventoryItem?.measurement?.weight ?? null,
        });
      }
    }
  }
  return out;
}

const PRODUCT_SET = `
mutation($input: ProductSetInput!, $identifier: ProductSetIdentifiers) {
  productSet(synchronous: true, input: $input, identifier: $identifier) {
    product { id title status variants(first: 1) { nodes { id sku } } }
    userErrors { field message code }
  }
}`;

/** Create one DRAFT product with a single variant. */
export async function createDraftProduct(shopify, { row, locationId, tags, initialQuantity }) {
  const d = row.data;
  const input = {
    title: d.title,
    status: 'DRAFT',
    tags,
    productOptions: [{ name: 'Title', values: [{ name: 'Default Title' }] }],
    variants: [{
      optionValues: [{ optionName: 'Title', name: 'Default Title' }],
      sku: row.code,
      price: d.price,
      ...(d.barcode ? { barcodes: [{ value: d.barcode }] } : {}),
      inventoryItem: {
        tracked: true,
        ...(d.cost ? { cost: d.cost } : {}),
        ...(d.weight ? { measurement: { weight: d.weight } } : {}),
      },
      inventoryQuantities: [{ locationId, name: 'available', quantity: initialQuantity }],
    }],
    ...(d.descriptionHtml ? { descriptionHtml: d.descriptionHtml } : {}),
    ...(d.vendor ? { vendor: d.vendor } : {}),
    ...(d.productType ? { productType: d.productType } : {}),
    ...(d.images.length ? { files: d.images.map((u) => ({ originalSource: u, contentType: 'IMAGE', alt: d.title })) } : {}),
  };
  const data = await shopify.request(PRODUCT_SET, { input }, { retrySafe: false, expectedCost: 100 });
  return data.productSet;
}

/** Update only the given product-level fields (title, descriptionHtml, files when none exist). */
export async function updateProductFields(shopify, productId, fields) {
  const data = await shopify.request(PRODUCT_SET, { input: fields, identifier: { id: productId } }, { retrySafe: false, expectedCost: 100 });
  return data.productSet;
}

const VARIANTS_UPDATE = `
mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants { id }
    userErrors { field message code }
  }
}`;

/** Update barcode / cost / weight on one variant. Safe to repeat (sets absolute values). */
export async function updateVariantFields(shopify, productId, variantId, { barcode, cost, weight }) {
  const v = { id: variantId };
  if (barcode !== undefined) v.barcodes = [{ value: barcode }];
  const inv = {};
  if (cost !== undefined) inv.cost = cost;
  if (weight !== undefined) inv.measurement = { weight };
  if (Object.keys(inv).length) v.inventoryItem = inv;
  const data = await shopify.request(VARIANTS_UPDATE, { productId, variants: [v] }, { retrySafe: true, expectedCost: 50 });
  const r = data.productVariantsBulkUpdate;
  if (r.userErrors?.length) throw new ShopifyError('Shopify rejected the variant update', { userErrors: r.userErrors });
  return r;
}
