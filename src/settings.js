// Non-secret settings, stored as JSON in the data folder. Secrets never go here.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_STOCK_SETTINGS } from './stock/rules.js';
import { DEFAULT_PRICING_SETTINGS } from './pricing/rules.js';

export const DEFAULT_SETTINGS = Object.freeze({
  dryRun: true,                        // nothing is written to Shopify while true
  paused: false,                       // scheduled runs skip while true
  selectionTag: 'supplier-novexco',    // only products with this tag are synced
  locationName: 'Novexco (supplier)',  // the Shopify location that holds Novexco stock
  stock: { ...DEFAULT_STOCK_SETTINGS },
  pricing: { ...DEFAULT_PRICING_SETTINGS, overrides: {} }, // off until you choose; see pricing/rules.js
  excludedSkus: [],                    // tagged products you've switched off in the app
  schedule: { mode: 'off', everyHours: 4 }, // 'off' or 'interval'
  autoApply: { enabled: false, approvedBy: null, approvedAt: null },
  supplierFields: [],                  // fields an import may overwrite on existing products (none by default)
});

export function dataDir(env = process.env) {
  return env.NOVEXCO_SYNC_DATA_DIR || join(process.cwd(), 'data');
}

export async function loadSettings(dir = dataDir()) {
  try {
    const saved = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'));
    return {
      ...structuredClone(DEFAULT_SETTINGS), ...saved,
      stock: { ...DEFAULT_SETTINGS.stock, ...(saved.stock || {}) },
      pricing: { ...structuredClone(DEFAULT_SETTINGS.pricing), ...(saved.pricing || {}) }, // saved groups replace the default list
      schedule: { ...DEFAULT_SETTINGS.schedule, ...(saved.schedule || {}) },
      autoApply: { ...DEFAULT_SETTINGS.autoApply, ...(saved.autoApply || {}) },
    };
  } catch (e) {
    if (e.code === 'ENOENT') return structuredClone(DEFAULT_SETTINGS);
    throw new Error(`settings.json could not be read: ${e.message}`);
  }
}

export async function saveSettings(settings, dir = dataDir()) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n', 'utf8');
}
