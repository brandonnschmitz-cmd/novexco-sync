// Builds an import preview: which rows would create a DRAFT product, which would update
// supplier-controlled fields on an existing product, and which are skipped or have errors.
// Writes nothing.

import { decideStock } from '../stock/rules.js';

export const SUPPLIER_FIELDS = [
  { key: 'title', label: 'Title' },
  { key: 'description', label: 'Description' },
  { key: 'images', label: 'Images (only added to products that have none)' },
  { key: 'barcode', label: 'Barcode' },
  { key: 'cost', label: 'Cost per item' },
  { key: 'weight', label: 'Weight' },
];

const sameWeight = (a, b) => (a?.unit === b?.unit && Number(a?.value) === Number(b?.value));

export function fieldDiffs(row, current, supplierFields) {
  const d = row.data;
  const on = new Set(supplierFields);
  const diffs = [];
  if (on.has('title') && d.title && d.title !== current.title) diffs.push({ field: 'title', old: current.title, new: d.title });
  if (on.has('description') && d.descriptionHtml && d.descriptionHtml !== current.descriptionHtml) diffs.push({ field: 'description', old: current.descriptionHtml, new: d.descriptionHtml });
  if (on.has('images') && d.images.length && !current.hasMedia) diffs.push({ field: 'images', old: '(none)', new: d.images });
  if (on.has('barcode') && d.barcode && d.barcode !== current.barcode) diffs.push({ field: 'barcode', old: current.barcode, new: d.barcode });
  if (on.has('cost') && d.cost && Number(d.cost) !== Number(current.cost)) diffs.push({ field: 'cost', old: current.cost, new: d.cost });
  if (on.has('weight') && d.weight && !sameWeight(d.weight, current.weight)) diffs.push({ field: 'weight', old: current.weight, new: d.weight });
  return diffs;
}

/**
 * @param {object} p
 * @param {object[]} p.rows          from readSheet()
 * @param {Map} p.existing           SKU -> variants (findVariantsBySku)
 * @param {object|null} p.novexco    NovexcoClient.inventory() result, or null if not checked
 * @param {string|null} p.novexcoError
 * @param {object} p.settings        full connector settings
 */
export function buildImportPlan({ id, fileName, rows, existing, novexco, novexcoError, settings, now = new Date() }) {
  const plan = {
    id, kind: 'import', fileName, createdAt: now.toISOString(), dryRun: settings.dryRun,
    supplierFields: settings.supplierFields, create: [], update: [], skipped: [], errors: [],
    novexcoChecked: Boolean(novexco), novexcoError: novexcoError || null,
  };

  const counts = new Map();
  for (const r of rows) if (r.code) counts.set(r.code, (counts.get(r.code) || 0) + 1);

  for (const r of rows) {
    if (r.errors.length) { plan.errors.push({ line: r.line, code: r.code, title: r.data.title, errors: r.errors }); continue; }
    if (counts.get(r.code) > 1) { plan.errors.push({ line: r.line, code: r.code, title: r.data.title, errors: ['This Novexco code appears more than once in the file'] }); continue; }

    const matches = existing.get(r.code) || [];
    if (matches.length > 1) {
      plan.skipped.push({ line: r.line, code: r.code, title: r.data.title, reason: `SKU is on ${matches.length} products in Shopify — fix the duplicate by hand` });
      continue;
    }
    if (matches.length === 1) {
      const cur = matches[0];
      if (!cur.tags.includes(settings.selectionTag)) {
        plan.skipped.push({ line: r.line, code: r.code, title: cur.title, reason: `Already in Shopify, not tagged “${settings.selectionTag}”, so the connector leaves it alone` });
        continue;
      }
      if (cur.variantCount !== 1) {
        plan.skipped.push({ line: r.line, code: r.code, title: cur.title, reason: 'Product has several variants — update it by hand' });
        continue;
      }
      const diffs = fieldDiffs(r, cur, settings.supplierFields);
      if (diffs.length === 0) {
        plan.skipped.push({ line: r.line, code: r.code, title: cur.title, reason: settings.supplierFields.length ? 'Already in Shopify, nothing to update' : 'Already in Shopify (no fields are set as supplier-controlled)' });
        continue;
      }
      plan.update.push({ line: r.line, code: r.code, title: cur.title, productId: cur.productId, variantId: cur.variantId, diffs, row: r });
      continue;
    }

    // New product.
    const item = { line: r.line, code: r.code, data: r.data, warnings: [...r.warnings], initialQuantity: 0, stockNote: '' };
    if (!novexco) {
      item.stockNote = 'Novexco not checked; starts at 0 (draft) until the stock sync runs';
    } else if (novexco.products.has(r.code)) {
      const p = novexco.products.get(r.code);
      const d = decideStock(p, settings.stock, { hasWarning: p.responseWarning });
      if (d.action === 'set') { item.initialQuantity = d.quantity; item.stockNote = `Novexco: ${d.quantity}`; }
      else { item.stockNote = 'Starts at 0 (draft); stock held:'; item.stockFlags = d.flags; }
      if (p.drop) item.warnings.push('Novexco marks this as drop-ship');
      if (p.status || p.statusPlant) item.warnings.push(`Novexco status code ${[p.status, p.statusPlant].filter(Boolean).join('/')}`);
    } else {
      item.warnings.push('Novexco did not recognise this code — stock will not sync until it is corrected');
      item.stockNote = 'Starts at 0 (draft)';
    }
    plan.create.push(item);
  }
  return plan;
}
