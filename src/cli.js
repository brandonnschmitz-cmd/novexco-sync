#!/usr/bin/env node
// Command line for the connector (the management screen will call the same functions).
//
//   node src/cli.js check                         read-only: test both connections
//   node src/cli.js preview                       dry run: build and save a stock plan
//   node src/cli.js apply <runId> --approved-by "Name"   write an approved plan (dry run must be off)
//
// Secrets come from environment variables set in the hosting provider (see .env.example).

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NovexcoClient, configFromEnv } from './novexco/client.js';
import { ShopifyClient, shopifyConfigFromEnv } from './shopify/graphql.js';
import { findLocation, loadSelectedVariants } from './shopify/inventory.js';
import { buildStockPlan, summarizePlan } from './sync/plan.js';
import { applyStockPlan } from './sync/apply.js';
import { AuditLog } from './audit.js';
import { loadSettings, dataDir } from './settings.js';

const log = (o) => console.error(JSON.stringify({ at: new Date().toISOString(), ...o }));

async function main([cmd, ...args]) {
  const dir = dataDir();
  const settings = await loadSettings(dir);
  const audit = new AuditLog(join(dir, 'audit.log'));

  if (!['check', 'preview', 'apply'].includes(cmd)) {
    console.log('Usage: check | preview | apply <runId> --approved-by "Name"');
    return 1;
  }

  const shopify = new ShopifyClient(shopifyConfigFromEnv());
  const location = await findLocation(shopify, settings.locationName);

  if (cmd === 'check') {
    const variants = await loadSelectedVariants(shopify, { tag: settings.selectionTag, locationId: location.id });
    console.log(`Shopify: connected. Location "${location.name}" found. ${variants.length} variant(s) tagged "${settings.selectionTag}".`);
    console.log(`Shopify permissions granted: ${shopify.scopes.join(', ') || '(none reported)'}`);
    const novexco = new NovexcoClient(configFromEnv(), { log });
    const sample = variants.find((v) => v.sku)?.sku;
    if (!sample) { console.log('Novexco: not tested (no tagged product with a SKU yet).'); return 0; }
    const r = await novexco.inventory([sample]);
    console.log(`Novexco: connected. ${sample}: ${r.products.has(sample) ? 'found' : 'not returned'}.`);
    return 0;
  }

  if (cmd === 'preview') {
    const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
    const variants = await loadSelectedVariants(shopify, { tag: settings.selectionTag, locationId: location.id });
    const novexco = new NovexcoClient(configFromEnv(), { log });
    const plan = await buildStockPlan({
      variants, settings: settings.stock, runId,
      fetchNovexco: (codes) => novexco.inventory(codes, { warehouses: settings.stock.warehouses }),
    });
    plan.locationId = location.id;
    await mkdir(join(dir, 'plans'), { recursive: true });
    await writeFile(join(dir, 'plans', `${runId}.json`), JSON.stringify(plan, null, 2));
    await audit.write({ type: 'preview', runId, ...summarizePlan(plan) });
    console.log(`Preview ${runId}:`, summarizePlan(plan));
    for (const c of plan.changes) console.log(`  CHANGE ${c.sku}  ${c.from} -> ${c.to}  ${c.variant.title}`);
    for (const h of plan.held) console.log(`  HOLD   ${h.sku}  ${h.reasons.join(', ')}`);
    for (const p of plan.problems) console.log(`  CHECK  ${p.type} ${p.sku ?? ''}`);
    console.log(settings.dryRun ? 'Dry run is ON: nothing was written.' : 'Nothing was written. Approve with the apply command.');
    return 0;
  }

  // apply
  const runId = args[0];
  const ai = args.indexOf('--approved-by');
  const approvedBy = ai >= 0 ? args[ai + 1] : null;
  if (!runId || !/^[\w-]+$/.test(runId)) throw new Error('Give the preview run id to apply');
  const plan = JSON.parse(await readFile(join(dir, 'plans', `${runId}.json`), 'utf8'));
  if (plan.locationId !== location.id) throw new Error('This plan was made for a different location');
  const r = await applyStockPlan({ shopify, plan, locationId: location.id, audit, approvedBy, dryRun: settings.dryRun });
  console.log(`Applied ${r.applied.length}, failed ${r.failed.length}`);
  for (const f of r.failed) console.log(`  FAILED ${f.sku}: ${f.error}`);
  return r.failed.length ? 2 : 0;
}

main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
  log({ level: 'error', msg: e.message, details: e.details });
  process.exit(1);
});
