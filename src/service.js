// Shared connector actions used by the web screen, the scheduler and the command line.
// One run at a time. Remembers the last successful sync and the last error.

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { NovexcoClient, configFromEnv } from './novexco/client.js';
import { ShopifyClient, shopifyConfigFromEnv } from './shopify/graphql.js';
import { findLocation, loadSelectedVariants } from './shopify/inventory.js';
import { buildStockPlan, summarizePlan } from './sync/plan.js';
import { applyStockPlan } from './sync/apply.js';
import { AuditLog } from './audit.js';
import { loadSettings, saveSettings, dataDir } from './settings.js';
import { readSheet } from './import/sheet.js';
import { buildImportPlan } from './import/plan.js';
import { applyImportPlan } from './import/apply.js';
import { findVariantsBySku } from './shopify/products.js';
import { shopCurrency } from './shopify/prices.js';
import { buildPricePlan, applyPricePlan } from './sync/prices.js';

// Automatic applies stop for manual review when a run looks unusual.
export const AUTO_APPLY_LIMITS = Object.freeze({ maxChanges: 200, maxShareToZero: 0.25 });

export class ConnectorService {
  constructor({ env = process.env, dir = dataDir(env), shopify, novexco, log = () => {} } = {}) {
    this.env = env;
    this.dir = dir;
    this.audit = new AuditLog(join(dir, 'audit.log'));
    this._shopify = shopify;
    this._novexco = novexco;
    this.log = log;
    this.running = null;
  }

  shopify() { return (this._shopify ||= new ShopifyClient(shopifyConfigFromEnv(this.env))); }
  novexco() { return (this._novexco ||= new NovexcoClient(configFromEnv(this.env), { log: this.log })); }

  settings() { return loadSettings(this.dir); }
  saveSettings(s) { return saveSettings(s, this.dir); }

  async state() {
    try { return JSON.parse(await readFile(join(this.dir, 'state.json'), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  }
  async #setState(patch) {
    const s = { ...(await this.state()), ...patch };
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, 'state.json'), JSON.stringify(s, null, 2));
    return s;
  }

  updateState(patch) { return this.#setState(patch); }

  /** Run fn exclusively; a second caller gets an error instead of a parallel run. */
  async #exclusive(name, fn) {
    if (this.running) throw new Error(`Another task is already running (${this.running}). Try again shortly.`);
    this.running = name;
    try { return await fn(); } finally { this.running = null; }
  }

  async preview({ trigger = 'manual' } = {}) {
    return this.#exclusive('preview', async () => {
      const settings = await this.settings();
      const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
      try {
        const shopify = this.shopify();
        const location = await findLocation(shopify, settings.locationName);
        let variants = await loadSelectedVariants(shopify, { tag: settings.selectionTag, locationId: location.id });
        const excluded = new Set(settings.excludedSkus || []);
        const skippedByYou = variants.filter((v) => excluded.has(v.sku)).map((v) => v.sku);
        variants = variants.filter((v) => !excluded.has(v.sku));
        const plan = await buildStockPlan({
          variants, settings: settings.stock, runId,
          fetchNovexco: (codes) => this.novexco().inventory(codes, { warehouses: settings.stock.warehouses }),
        });
        plan.locationId = location.id;
        plan.trigger = trigger;
        plan.excludedSkus = skippedByYou;
        plan.dryRun = settings.dryRun;
        plan.prices = { mode: settings.pricing.mode, changes: [], unchanged: [], held: [], warnings: [] };
        if (settings.pricing.mode !== 'off') {
          try {
            plan.prices = await buildPricePlan({
              variants, settings: settings.pricing, shopCurrency: await shopCurrency(shopify),
              fetchPrices: (codes) => this.novexco().prices(codes),
            });
          } catch (e) {
            // Stock can still go ahead; prices are simply not changed this time.
            plan.prices.error = e.message;
            await this.#recordError('price preview', e, runId);
          }
        }
        await mkdir(join(this.dir, 'plans'), { recursive: true });
        await writeFile(join(this.dir, 'plans', `${runId}.json`), JSON.stringify(plan, null, 2));
        await this.#prunePlans();
        await this.audit.write({ type: 'preview', runId, trigger, ...summarizePlan(plan) });
        await this.#setState({ lastPreviewAt: plan.createdAt, lastPreviewId: runId, ...(plan.prices.error ? {} : { lastError: null }) });
        return plan;
      } catch (e) {
        await this.#recordError('preview', e, runId);
        throw e;
      }
    });
  }

  async getPlan(runId) {
    if (!/^[\w-]+$/.test(runId || '')) throw new Error('Bad preview id');
    return JSON.parse(await readFile(join(this.dir, 'plans', `${runId}.json`), 'utf8'));
  }

  async apply(runId, { approvedBy }) {
    return this.#exclusive('apply', async () => {
      const settings = await this.settings();
      const plan = await this.getPlan(runId);
      if (plan.appliedAt) throw new Error('This preview has already been applied.');
      try {
        const shopify = this.shopify();
        const location = await findLocation(shopify, settings.locationName);
        if (plan.locationId !== location.id) throw new Error('This preview was made for a different location.');
        const r = await applyStockPlan({ shopify, plan, locationId: location.id, audit: this.audit, approvedBy, dryRun: settings.dryRun });
        r.prices = await applyPricePlan({ shopify, plan: plan.prices, runId, audit: this.audit, approvedBy });
        const failedCount = r.failed.length + r.prices.failed.length;
        plan.appliedAt = new Date().toISOString();
        plan.approvedBy = approvedBy;
        plan.applyResult = r;
        await writeFile(join(this.dir, 'plans', `${runId}.json`), JSON.stringify(plan, null, 2));
        const patch = { lastApplyAt: plan.appliedAt, lastApplyId: runId };
        if (failedCount === 0) Object.assign(patch, { lastSuccessAt: plan.appliedAt, lastError: null });
        else patch.lastError = { at: plan.appliedAt, during: 'apply', message: `${failedCount} item(s) failed; see the change log` };
        await this.#setState(patch);
        if (failedCount === 0 && approvedBy && !approvedBy.startsWith('schedule')) {
          await this.#setState({ manualApplySucceeded: true, ...(r.prices.applied.length ? { manualPriceApplySucceeded: true } : {}) });
        }
        return r;
      } catch (e) {
        await this.#recordError('apply', e, runId);
        throw e;
      }
    });
  }

  /** Read an uploaded CSV and build an import preview. Writes nothing to Shopify. */
  async importPreview({ fileName, text }) {
    return this.#exclusive('import preview', async () => {
      const settings = await this.settings();
      const id = 'imp-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
      const sheet = readSheet(text);
      if (sheet.fileErrors.length) {
        const err = new Error(sheet.fileErrors.join(' '));
        err.fileErrors = sheet.fileErrors;
        throw err;
      }
      try {
        const shopify = this.shopify();
        await findLocation(shopify, settings.locationName); // fail early if the location is missing
        const codes = [...new Set(sheet.rows.filter((r) => r.code && !r.errors.length).map((r) => r.code))];
        const existing = codes.length ? await findVariantsBySku(shopify, codes) : new Map();
        const newCodes = codes.filter((c) => !(existing.get(c) || []).length);
        let novexco = null, novexcoError = null, prices = null, pricesError = null, currency = 'CAD';
        if (newCodes.length) {
          try { novexco = await this.novexco().inventory(newCodes, { warehouses: settings.stock.warehouses }); }
          catch (e) { novexcoError = e.message; }
          try { currency = await shopCurrency(shopify); prices = await this.novexco().prices(newCodes); }
          catch (e) { pricesError = e.message; }
        }
        const plan = buildImportPlan({ id, fileName, rows: sheet.rows, existing, novexco, novexcoError, prices, pricesError, shopCurrency: currency, settings });
        plan.unknownColumns = sheet.unknownColumns || [];
        await mkdir(join(this.dir, 'imports'), { recursive: true });
        await writeFile(join(this.dir, 'imports', `${id}.json`), JSON.stringify(plan, null, 2));
        await this.audit.write({ type: 'import-preview', runId: id, fileName, create: plan.create.length, update: plan.update.length, skipped: plan.skipped.length, errors: plan.errors.length });
        return plan;
      } catch (e) {
        await this.#recordError('import preview', e, id);
        throw e;
      }
    });
  }

  async getImport(id) {
    if (!/^imp-[\w-]+$/.test(id || '')) throw new Error('Bad import id');
    return JSON.parse(await readFile(join(this.dir, 'imports', `${id}.json`), 'utf8'));
  }

  async importApply(id, { approvedBy }) {
    return this.#exclusive('import', async () => {
      const settings = await this.settings();
      const plan = await this.getImport(id);
      try {
        const shopify = this.shopify();
        const location = await findLocation(shopify, settings.locationName);
        const r = await applyImportPlan({ shopify, plan, settings, locationId: location.id, audit: this.audit, approvedBy });
        plan.appliedAt = new Date().toISOString();
        plan.approvedBy = approvedBy;
        plan.applyResult = r;
        await writeFile(join(this.dir, 'imports', `${id}.json`), JSON.stringify(plan, null, 2));
        return r;
      } catch (e) {
        await this.#recordError('import', e, id);
        throw e;
      }
    });
  }

  /** Scheduled run: always previews; applies only when every safety condition holds. */
  async scheduledRun() {
    const settings = await this.settings();
    if (settings.paused) return { skipped: 'paused' };
    const plan = await this.preview({ trigger: 'schedule' });
    const state = await this.state();
    const why = autoApplyBlockers(plan, settings, state);
    if (why.length) {
      await this.audit.write({ type: 'auto-apply-skipped', runId: plan.runId, reasons: why });
      if (plan.changes.length === 0 && !(plan.prices?.changes?.length)) {
        await this.#setState({ lastSuccessAt: plan.createdAt });
      }
      return { previewed: plan.runId, applied: false, reasons: why };
    }
    const r = await this.apply(plan.runId, { approvedBy: `schedule (auto-apply approved by ${settings.autoApply.approvedBy})` });
    return { previewed: plan.runId, applied: true, result: r };
  }

  async #recordError(during, e, runId) {
    const err = { at: new Date().toISOString(), during, runId, message: e.message, details: e.details };
    this.log({ level: 'error', ...err });
    await this.audit.write({ type: 'error', ...err });
    await this.#setState({ lastError: err });
  }

  async #prunePlans(keep = 200) {
    const files = (await readdir(join(this.dir, 'plans'))).filter((f) => f.endsWith('.json')).sort();
    for (const f of files.slice(0, Math.max(0, files.length - keep))) await unlink(join(this.dir, 'plans', f));
  }
}

export function autoApplyBlockers(plan, settings, state) {
  const why = [];
  if (settings.dryRun) why.push('dry run is on');
  if (!settings.autoApply?.enabled) why.push('automatic updates are off');
  else if (!settings.autoApply.approvedBy) why.push('automatic updates have no recorded approval');
  if (!state.manualApplySucceeded) why.push('no manual update has succeeded yet');
  const priceChanges = plan.prices?.changes || [];
  if (plan.changes.length + priceChanges.length > AUTO_APPLY_LIMITS.maxChanges) why.push(`more than ${AUTO_APPLY_LIMITS.maxChanges} changes`);
  if (priceChanges.length && !state.manualPriceApplySucceeded) why.push('price changes need one approved manual update first');
  if (priceChanges.some((c) => c.flags.includes('big-price-change'))) why.push('a price would change by more than your limit');
  const toZero = plan.changes.filter((c) => c.to === 0 && c.from > 0).length;
  const checked = plan.changes.length + plan.unchanged.length;
  if (checked > 0 && toZero / checked > AUTO_APPLY_LIMITS.maxShareToZero) why.push('an unusual number of products would drop to zero');
  if (plan.changes.length === 0 && priceChanges.length === 0) why.push('nothing to change');
  return why;
}
