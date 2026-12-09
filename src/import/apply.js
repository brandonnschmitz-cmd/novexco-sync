// Applies an approved import preview. Creates DRAFT products and updates only
// supplier-controlled fields, and only where Shopify still shows the value the preview saw.

import { findVariantsBySku, createDraftProduct, updateProductFields, updateVariantFields } from '../shopify/products.js';
import { fieldDiffs } from './plan.js';

const MAX_AGE_MS = 2 * 60 * 60 * 1000;

export async function applyImportPlan({ shopify, plan, settings, locationId, audit, approvedBy, now = new Date() }) {
  if (settings.dryRun !== false) throw new Error('Dry-run mode is on: nothing was written. Turn dry run off to import.');
  if (!approvedBy) throw new Error('This import has not been approved.');
  if (plan.appliedAt) throw new Error('This import has already been applied.');
  if (now - new Date(plan.createdAt) > MAX_AGE_MS) throw new Error('This preview is more than 2 hours old. Upload the file again.');

  const result = { created: [], updated: [], skipped: [], failed: [] };
  await audit.write({ type: 'import-start', runId: plan.id, approvedBy, create: plan.create.length, update: plan.update.length });

  for (const item of plan.create) {
    try {
      const now = (await findVariantsBySku(shopify, [item.code])).get(item.code) || [];
      if (now.length) { result.skipped.push({ code: item.code, reason: 'Appeared in Shopify since the preview — not created again' }); continue; }
      const tags = [...new Set([settings.selectionTag, 'novexco-import', ...item.data.tags])];
      const r = await createDraftProduct(shopify, { row: item, locationId, tags, initialQuantity: item.initialQuantity });
      if (r.userErrors?.length || !r.product) {
        const msg = (r.userErrors || []).map((u) => u.message).join('; ') || 'No product returned';
        result.failed.push({ code: item.code, error: msg });
        await audit.write({ type: 'import-rejected', runId: plan.id, sku: item.code, userErrors: r.userErrors });
        continue;
      }
      result.created.push({ code: item.code, productId: r.product.id, title: r.product.title });
      await audit.write({ type: 'product-created', runId: plan.id, sku: item.code, productId: r.product.id, title: item.data.title, price: item.data.price, cost: item.data.cost, status: 'DRAFT', initialQuantity: item.initialQuantity });
    } catch (e) {
      const msg = /timed out|Network/.test(e.message)
        ? `${e.message}. It may or may not have been created — the next preview will show it if it was.`
        : e.message;
      result.failed.push({ code: item.code, error: msg });
      await audit.write({ type: 'import-error', runId: plan.id, sku: item.code, error: e.message });
    }
  }

  for (const u of plan.update) {
    try {
      const cur = ((await findVariantsBySku(shopify, [u.code])).get(u.code) || []);
      if (cur.length !== 1 || cur[0].productId !== u.productId) { result.skipped.push({ code: u.code, reason: 'Product changed in Shopify since the preview' }); continue; }
      // Only apply fields whose Shopify value is still what the preview showed.
      const fresh = fieldDiffs(u.row, cur[0], plan.supplierFields);
      const stillSame = (d) => fresh.some((f) => f.field === d.field && JSON.stringify(f.old) === JSON.stringify(d.old));
      const todo = u.diffs.filter(stillSame);
      const changed = u.diffs.filter((d) => !stillSame(d)).map((d) => d.field);
      if (changed.length) result.skipped.push({ code: u.code, reason: `Edited in Shopify since the preview, left alone: ${changed.join(', ')}` });
      if (!todo.length) continue;

      const productFields = {};
      for (const d of todo) {
        if (d.field === 'title') productFields.title = d.new;
        if (d.field === 'description') productFields.descriptionHtml = d.new;
        if (d.field === 'images') productFields.files = d.new.map((url) => ({ originalSource: url, contentType: 'IMAGE', alt: u.title }));
      }
      if (Object.keys(productFields).length) {
        const r = await updateProductFields(shopify, u.productId, productFields);
        if (r.userErrors?.length) throw new Error(r.userErrors.map((x) => x.message).join('; '));
      }
      const variantFields = {};
      for (const d of todo) if (['barcode', 'cost', 'weight'].includes(d.field)) variantFields[d.field] = d.new;
      if (Object.keys(variantFields).length) await updateVariantFields(shopify, u.productId, u.variantId, variantFields);

      result.updated.push({ code: u.code, fields: todo.map((d) => d.field) });
      for (const d of todo) await audit.write({ type: 'product-updated', runId: plan.id, sku: u.code, productId: u.productId, field: d.field, old: d.old, new: d.new });
    } catch (e) {
      result.failed.push({ code: u.code, error: e.message });
      await audit.write({ type: 'import-error', runId: plan.id, sku: u.code, error: e.message });
    }
  }

  await audit.write({ type: 'import-end', runId: plan.id, created: result.created.length, updated: result.updated.length, skipped: result.skipped.length, failed: result.failed.length });
  return result;
}
