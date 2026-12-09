// Builds a stock plan (dry run): what would change, what is held and why. Writes nothing.

import { decideStock } from '../stock/rules.js';

/**
 * @param {object} p
 * @param {object[]} p.variants   from loadSelectedVariants()
 * @param {Function} p.fetchNovexco async (codes[]) => NovexcoClient.inventory() result
 * @param {object} p.settings     stock settings (see stock/rules.js)
 */
export async function buildStockPlan({ variants, fetchNovexco, settings, runId, now = new Date() }) {
  const plan = { runId, createdAt: now.toISOString(), settings, changes: [], unchanged: [], held: [], problems: [] };

  // 1. Map Novexco code (= Shopify SKU) -> exactly one variant.
  const bySku = new Map();
  for (const v of variants) {
    if (!v.sku) { plan.problems.push({ type: 'no-sku', variant: brief(v) }); continue; }
    if (!bySku.has(v.sku)) bySku.set(v.sku, []);
    bySku.get(v.sku).push(v);
  }
  const mapped = new Map();
  for (const [sku, list] of bySku) {
    if (list.length > 1) { plan.problems.push({ type: 'ambiguous-sku', sku, variants: list.map(brief) }); continue; }
    const v = list[0];
    if (!v.tracked) { plan.problems.push({ type: 'not-tracked', sku, variant: brief(v) }); continue; }
    if (!v.stockedAtLocation || v.currentAvailable === null) {
      plan.problems.push({ type: 'not-stocked-at-novexco-location', sku, variant: brief(v) });
      continue;
    }
    mapped.set(sku, v);
  }
  if (mapped.size === 0) return plan;

  // 2. Ask Novexco. If this throws, the whole run stops and nothing is planned.
  const nx = await fetchNovexco([...mapped.keys()]);

  for (const code of nx.missing) plan.held.push({ sku: code, variant: brief(mapped.get(code)), reasons: ['not-returned-by-novexco'] });
  for (const code of nx.duplicates) plan.held.push({ sku: code, variant: brief(mapped.get(code)), reasons: ['returned-twice-by-novexco'] });
  for (const w of nx.warnings) plan.problems.push({ type: 'novexco-warning', message: w.message });

  // 3. Decide each product.
  for (const [code, product] of nx.products) {
    const v = mapped.get(code);
    if (!v) { plan.problems.push({ type: 'unexpected-code-from-novexco', sku: code }); continue; }
    const d = decideStock(product, settings, { hasWarning: product.responseWarning });
    const base = { sku: code, variant: brief(v), flags: d.flags, detail: d.detail };
    if (d.action === 'hold') { plan.held.push({ ...base, reasons: d.flags }); continue; }
    if (d.quantity === v.currentAvailable) { plan.unchanged.push({ ...base, quantity: d.quantity }); continue; }
    plan.changes.push({ ...base, inventoryItemId: v.inventoryItemId, from: v.currentAvailable, to: d.quantity });
  }
  return plan;
}

function brief(v) {
  return v && { variantId: v.variantId, title: v.title, sku: v.sku, productStatus: v.productStatus };
}

export function summarizePlan(plan) {
  return {
    changes: plan.changes.length,
    unchanged: plan.unchanged.length,
    held: plan.held.length,
    problems: plan.problems.length,
    priceChanges: plan.prices?.changes?.length || 0,
    pricesHeld: plan.prices?.held?.length || 0,
    ...(plan.prices?.error ? { priceError: plan.prices.error } : {}),
  };
}
