// Reads and writes the Shopify data the stock sync needs.
// Access scopes needed (shopify.dev access-scopes page): read_products, read_locations,
// read_inventory, write_inventory. Nothing else.

import { randomUUID } from 'node:crypto';
import { ShopifyError } from './graphql.js';

export async function findLocation(shopify, name) {
  const data = await shopify.request(
    `query($q: String!) { locations(first: 10, query: $q) { nodes { id name isActive } } }`,
    { q: `name:"${name.replace(/"/g, '')}"` },
  );
  const exact = data.locations.nodes.filter((l) => l.name === name);
  if (exact.length === 0) throw new ShopifyError(`Shopify location "${name}" not found. Create it in Settings → Locations first.`);
  if (exact.length > 1) throw new ShopifyError(`More than one Shopify location is named "${name}"`);
  if (!exact[0].isActive) throw new ShopifyError(`Shopify location "${name}" is not active`);
  return exact[0];
}

const VARIANTS_QUERY = `
query($q: String!, $after: String, $loc: ID!) {
  productVariants(first: 100, after: $after, query: $q) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id sku title price
      product { id title status tags }
      inventoryItem {
        id tracked unitCost { amount }
        inventoryLevel(locationId: $loc) { id quantities(names: ["available"]) { name quantity } }
      }
    }
  }
}`;

/**
 * Every variant on products carrying the selection tag (default "supplier-novexco"),
 * with its current available quantity at the Novexco location.
 */
export async function loadSelectedVariants(shopify, { tag, locationId }) {
  const out = [];
  let after = null;
  for (let page = 0; page < 500; page++) {
    const data = await shopify.request(VARIANTS_QUERY, { q: `tag:"${tag.replace(/"/g, '')}"`, after, loc: locationId }, { expectedCost: 300 });
    for (const v of data.productVariants.nodes) {
      const level = v.inventoryItem?.inventoryLevel;
      const avail = level?.quantities?.find((q) => q.name === 'available');
      out.push({
        variantId: v.id,
        sku: (v.sku || '').trim(),
        title: `${v.product.title}${v.title && v.title !== 'Default Title' ? ' – ' + v.title : ''}`,
        productId: v.product.id,
        productStatus: v.product.status,
        tags: v.product.tags || [],
        inventoryItemId: v.inventoryItem?.id ?? null,
        tracked: Boolean(v.inventoryItem?.tracked),
        stockedAtLocation: Boolean(level),
        currentAvailable: avail ? avail.quantity : null,
        price: v.price ?? null,
        cost: v.inventoryItem?.unitCost?.amount ?? null,
      });
    }
    if (!data.productVariants.pageInfo.hasNextPage) return out;
    after = data.productVariants.pageInfo.endCursor;
  }
  throw new ShopifyError('Too many variants to page through safely');
}

const SET_MUTATION = `
mutation($input: InventorySetQuantitiesInput!, $key: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $key) {
    inventoryAdjustmentGroup { changes { name delta quantityAfterChange item { id } } }
    userErrors { code field message }
  }
}`;

/**
 * Set "available" at one location. Uses compare-and-swap (changeFromQuantity = the value
 * seen when the plan was made), so a quantity that changed since then (e.g. a sale) is
 * NOT overwritten; it comes back as an error and is re-planned next run.
 * @param {{inventoryItemId: string, from: number, to: number}[]} changes
 */
export async function setAvailable(shopify, { locationId, changes, runId }) {
  const key = randomUUID(); // same key reused on retry => applied at most once
  const data = await shopify.request(SET_MUTATION, {
    key,
    input: {
      name: 'available',
      reason: 'correction',
      referenceDocumentUri: `gid://novexco-sync/SyncRun/${runId}`,
      quantities: changes.map((c) => ({
        inventoryItemId: c.inventoryItemId,
        locationId,
        quantity: c.to,
        changeFromQuantity: c.from,
      })),
    },
  }, { retrySafe: true });
  const r = data.inventorySetQuantities;
  return { userErrors: r.userErrors || [], changes: r.inventoryAdjustmentGroup?.changes || [] };
}
