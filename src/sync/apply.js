// Applies an approved stock plan to Shopify, in small batches, logging old and new values.
// Refuses to run unless dry run has been switched off AND the plan was explicitly approved.

import { setAvailable } from '../shopify/inventory.js';

const BATCH = 25;
const MAX_PLAN_AGE_MS = 2 * 60 * 60 * 1000; // a plan older than 2 hours must be rebuilt

export async function applyStockPlan({ shopify, plan, locationId, audit, approvedBy, dryRun, now = new Date() }) {
  if (dryRun !== false) throw new Error('Dry-run mode is on: nothing was written. Turn dry run off to apply.');
  if (!approvedBy) throw new Error('This plan has not been approved.');
  if (now - new Date(plan.createdAt) > MAX_PLAN_AGE_MS) throw new Error('This plan is more than 2 hours old. Build a new preview.');

  const result = { applied: [], failed: [] };
  await audit.write({ type: 'apply-start', runId: plan.runId, approvedBy, changes: plan.changes.length });

  for (let i = 0; i < plan.changes.length; i += BATCH) {
    const batch = plan.changes.slice(i, i + BATCH);
    let r;
    try {
      r = await setAvailable(shopify, { locationId, runId: plan.runId, changes: batch });
    } catch (e) {
      for (const c of batch) result.failed.push({ sku: c.sku, error: e.message });
      await audit.write({ type: 'apply-error', runId: plan.runId, skus: batch.map((c) => c.sku), error: e.message, details: e.details });
      continue;
    }
    if (r.userErrors.length) {
      // Shopify rejects the whole call when any line fails (e.g. quantity changed since the preview).
      for (const c of batch) result.failed.push({ sku: c.sku, error: r.userErrors.map((u) => `${u.code}: ${u.message}`).join('; ') });
      await audit.write({ type: 'apply-rejected', runId: plan.runId, skus: batch.map((c) => c.sku), userErrors: r.userErrors });
      continue;
    }
    for (const c of batch) {
      result.applied.push({ sku: c.sku, from: c.from, to: c.to });
      await audit.write({ type: 'stock-set', runId: plan.runId, sku: c.sku, variantId: c.variant.variantId, inventoryItemId: c.inventoryItemId, field: 'available', old: c.from, new: c.to });
    }
  }
  await audit.write({ type: 'apply-end', runId: plan.runId, applied: result.applied.length, failed: result.failed.length });
  return result;
}
