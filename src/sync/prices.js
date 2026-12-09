// Price plan (dry run) and price apply. Same pattern as stock: preview -> approve -> apply,
// every write logged with old and new values.

import { decideCost, decidePrice, toCents, fromCents } from '../pricing/rules.js';
import { readVariantPrices, setVariantPrices } from '../shopify/prices.js';

/**
 * @param {object} p
 * @param {object[]} p.variants      from loadSelectedVariants() (exclusions already removed)
 * @param {Function} p.fetchPrices   async (codes[]) => NovexcoClient.prices() result
 * @param {object} p.settings        pricing settings
 * @param {string} p.shopCurrency
 */
export async function buildPricePlan({ variants, fetchPrices, settings, shopCurrency }) {
  const plan = { mode: settings.mode, settings, shopCurrency, changes: [], unchanged: [], held: [], warnings: [] };
  if (settings.mode === 'off') return plan;

  // One variant per SKU; anything else is already reported as a problem by the stock plan.
  const bySku = new Map();
  for (const v of variants) if (v.sku) bySku.set(v.sku, bySku.has(v.sku) ? null : v);
  const mapped = new Map([...bySku].filter(([, v]) => v));
  if (mapped.size === 0) return plan;

  const nx = await fetchPrices([...mapped.keys()]); // throws on failure: no price changes at all
  for (const w of nx.warnings) plan.warnings.push(w.message);

  for (const [sku, v] of mapped) {
    const base = { sku, variant: { variantId: v.variantId, productId: v.productId, title: v.title, productStatus: v.productStatus } };
    if (nx.errors.has(sku)) { plan.held.push({ ...base, reasons: ['novexco-price-error'], detail: { error: nx.errors.get(sku) } }); continue; }
    if (nx.missing.includes(sku)) { plan.held.push({ ...base, reasons: ['not-returned-by-novexco'] }); continue; }

    const c = decideCost(nx.products.get(sku), settings, { shopCurrency });
    if (c.action === 'hold') { plan.held.push({ ...base, reasons: c.flags, detail: c.detail }); continue; }

    const oldCost = v.cost === null ? null : toCents(v.cost);
    const oldPrice = v.price === null ? null : toCents(v.price);
    const item = {
      ...base, unit: c.unit, basis: c.basis, flags: [...c.flags], detail: c.detail,
      cost: { from: v.cost, to: fromCents(c.costCents) },
      price: { from: v.price, to: v.price },
      marginPct: null,
    };

    if (settings.mode === 'cost-and-price') {
      const p = decidePrice({ costCents: c.costCents, currentPriceCents: oldPrice, sku, settings, tags: v.tags });
      item.flags.push(...p.flags);
      if (p.action === 'hold') {
        plan.held.push({ ...base, reasons: p.flags.filter((f) => HOLD_FLAGS.has(f)), detail: { ...c.detail, costCents: c.costCents, proposed: p.priceCents ? fromCents(p.priceCents) : null, marginPct: round1(p.marginPct) } });
        continue;
      }
      if (p.action === 'set') item.price.to = fromCents(p.priceCents);
      item.marginPct = round1(p.marginPct);
    } else if (oldPrice) {
      item.marginPct = round1((oldPrice - c.costCents) / oldPrice * 100);
    }

    const costChanges = oldCost !== c.costCents;
    const priceChanges = item.price.to !== item.price.from && toCents(item.price.to) !== oldPrice;
    if (!costChanges) item.cost.to = item.cost.from;
    if (!priceChanges) item.price.to = item.price.from;
    (costChanges || priceChanges ? plan.changes : plan.unchanged).push(item);
  }
  return plan;
}

const HOLD_FLAGS = new Set(['no-pricing-rule', 'below-minimum-margin', 'manual-price-below-minimum-margin', 'manual-price-unreadable']);
const round1 = (n) => (n === null || n === undefined ? null : Math.round(n * 10) / 10);

/**
 * Apply approved price changes. A product whose price or cost changed in Shopify since the
 * preview is skipped (never overwritten), like stock's compare-and-swap.
 */
export async function applyPricePlan({ shopify, plan, runId, audit, approvedBy }) {
  const result = { applied: [], failed: [] };
  const changes = plan?.changes || [];
  if (changes.length === 0) return result;
  await audit.write({ type: 'price-apply-start', runId, approvedBy, changes: changes.length });

  let current;
  try { current = await readVariantPrices(shopify, changes.map((c) => c.variant.variantId)); }
  catch (e) {
    for (const c of changes) result.failed.push({ sku: c.sku, error: e.message });
    await audit.write({ type: 'price-apply-error', runId, error: e.message });
    return result;
  }

  const byProduct = new Map();
  for (const c of changes) {
    const now = current.get(c.variant.variantId);
    if (!now) { result.failed.push({ sku: c.sku, error: 'product no longer found in Shopify' }); continue; }
    if (toCents(now.price) !== toCents(c.price.from) || toCents(now.cost) !== toCents(c.cost.from)) {
      result.failed.push({ sku: c.sku, error: 'price or cost changed in Shopify since the preview; left as is' });
      await audit.write({ type: 'price-skipped-changed', runId, sku: c.sku, expected: { price: c.price.from, cost: c.cost.from }, found: { price: now.price, cost: now.cost } });
      continue;
    }
    const pid = now.productId || c.variant.productId;
    if (!byProduct.has(pid)) byProduct.set(pid, []);
    byProduct.get(pid).push(c);
  }

  for (const [productId, list] of byProduct) {
    const items = list.map((c) => ({
      variantId: c.variant.variantId,
      ...(c.price.to !== c.price.from ? { price: c.price.to } : {}),
      ...(c.cost.to !== c.cost.from ? { cost: c.cost.to } : {}),
    }));
    try {
      await setVariantPrices(shopify, productId, items);
      for (const c of list) {
        result.applied.push({ sku: c.sku, price: c.price, cost: c.cost });
        await audit.write({ type: 'price-set', runId, sku: c.sku, variantId: c.variant.variantId, old: { price: c.price.from, cost: c.cost.from }, new: { price: c.price.to, cost: c.cost.to }, basis: c.basis });
      }
    } catch (e) {
      for (const c of list) result.failed.push({ sku: c.sku, error: e.message });
      await audit.write({ type: 'price-apply-rejected', runId, skus: list.map((c) => c.sku), error: e.message, userErrors: e.details?.userErrors });
    }
  }
  await audit.write({ type: 'price-apply-end', runId, applied: result.applied.length, failed: result.failed.length });
  return result;
}
