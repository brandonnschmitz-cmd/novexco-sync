// Decides what Shopify stock quantity (if any) to propose for one Novexco product.
// Returns a decision; it never writes anything.
//
// Settings (all user-configurable; defaults = recommendations pending the store owner's approval):
//   warehouses:       codes that count toward Shopify stock (default ['2913'] = Calgary).
//                     Each code is counted once. Never summed across the same code twice.
//   buffer:           subtract this from the total; never below 0 (default 0).
//   emptyMeansZero:   Novexco docs say empty QUANTITY = out of stock. Off until Novexco
//                     confirms in writing; while off, empty = hold + flag (default false).
//   syncDropShip:     sync products with DROP = "X"? Docs say their quantities may not
//                     reflect real stock (default false = hold + flag).
//   blockedStatuses:  PRODUCT_STATUS codes known to mean blocked/discontinued. Unknown codes
//                     are always flagged. Status never changes stock or publishing on its own.

export const DEFAULT_STOCK_SETTINGS = Object.freeze({
  warehouses: ['2913'],
  buffer: 0,
  emptyMeansZero: false,
  syncDropShip: false,
  blockedStatuses: [],
});

const INT = /^\d+(\.0+)?$/;

/**
 * @param {object} product  one entry from parseInventoryResponse().products
 * @param {object} [settings]
 * @param {{hasWarning?: boolean}} [responseInfo]
 * @returns {{action: 'set'|'hold', quantity: number|null, flags: string[], detail: object}}
 */
export function decideStock(product, settings = DEFAULT_STOCK_SETTINGS, responseInfo = {}) {
  const s = { ...DEFAULT_STOCK_SETTINGS, ...settings };
  const flags = [];
  const hold = (reason) => ({ action: 'hold', quantity: null, flags: [...flags, reason], detail });
  const detail = { counted: [], ignored: [] };

  if (responseInfo.hasWarning) return hold('response-warning: Novexco MESSAGE was not empty');
  if (!product || !product.code) return hold('missing-product-code');
  if (product.drop && !s.syncDropShip) return hold('drop-ship: quantities may not reflect supplier stock');

  for (const st of [product.status, product.statusPlant]) {
    if (st) flags.push(s.blockedStatuses.includes(st) ? `status-blocked:${st}` : `status-unknown:${st}`);
  }

  const wanted = [...new Set(s.warehouses)];
  if (wanted.length === 0) return hold('no-warehouses-configured');

  let total = 0;
  for (const code of wanted) {
    const matches = product.warehouses.filter((w) => w.code === code);
    if (matches.length === 0) return hold(`warehouse-missing:${code}`);
    if (matches.length > 1) return hold(`warehouse-duplicated:${code}`);
    const raw = matches[0].quantityRaw;
    if (raw === null) return hold(`quantity-missing:${code}`);
    if (raw === '') {
      if (!s.emptyMeansZero) return hold(`quantity-empty:${code}`);
      detail.counted.push({ code, quantity: 0, note: 'empty treated as 0 (setting)' });
      continue;
    }
    if (!INT.test(raw)) return hold(`quantity-not-a-whole-number:${code}=${raw}`);
    const q = Number(raw);
    detail.counted.push({ code, quantity: q });
    total += q;
  }
  for (const w of product.warehouses) {
    if (!wanted.includes(w.code)) detail.ignored.push({ code: w.code, quantityRaw: w.quantityRaw });
  }

  const buffer = Number.isInteger(s.buffer) && s.buffer > 0 ? s.buffer : 0;
  const quantity = Math.max(0, total - buffer);
  return { action: 'set', quantity, flags, detail: { ...detail, total, buffer } };
}
