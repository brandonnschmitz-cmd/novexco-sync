// Supplier cost and selling-price rules. Pure functions, money in whole cents.
//
// Supplier cost comes from Novexco GetPrice. Selling price is worked out from cost by YOUR
// rule (markup or margin), rounded UP, then checked against your minimum margin.
// Anything unclear holds the product (no change) instead of guessing; nothing is ever 0.

export const DEFAULT_PRICING_SETTINGS = Object.freeze({
  mode: 'off',              // 'off' | 'cost' (Cost per item only) | 'cost-and-price'
  usePromoPrice: false,     // Novexco promo prices are temporary; off = cost uses the regular price
  feeRegion: 'AB',          // add Novexco's regional fee for this province to cost ('' = don't)
  // Owner's rule (2026-12-09): 40–45% profit margin on everything except paper and ink/toner.
  // 40% margin rounded up to .99 lands at 40% or a little above.
  method: 'margin',         // 'markup' (% on top of cost) | 'margin' (% of selling price)
  percent: 40,
  rounding: 'end-99',       // 'cents' | 'end-99' | 'end-95' | 'whole'
  minMarginPercent: 40,     // never propose a price under this margin
  maxChangePercent: 25,     // bigger changes are flagged and stop automatic updates
  overrides: {},            // sku -> { type: 'fixed', price: '12.99', belowMinimumOk: bool } | { type: 'keep' }
  // Different rules for products carrying a Shopify tag. First match wins; a per-product
  // override still beats these. rule: 'markup' | 'margin' | 'keep' (don't change the price).
  // newRule/newPercent: used only for NEW products (no price yet), e.g. from the import.
  // Ink & toner (owner, 2026-12-09): existing prices are left alone (matched to Staples; cost
  // still updates); new ones start at a 15% markup (about 13% margin) until a margin is chosen.
  groups: [{ tag: 'ink-toner', rule: 'keep', percent: null, minMarginPercent: 13, newRule: 'markup', newPercent: 15 }],
});

export const MAX_GROUPS = 6;

/** The pricing rule for a product: its tag group if any, otherwise the main rule. */
export function ruleFor(tags, settings, { isNew = false } = {}) {
  const have = new Set((tags || []).map((t) => String(t).trim().toLowerCase()));
  const g = (settings.groups || []).find((x) => x.tag && have.has(x.tag.trim().toLowerCase()));
  if (!g) return { method: settings.method, percent: settings.percent, minMarginPercent: settings.minMarginPercent, group: null };
  const useNew = isNew && g.newRule && g.newRule !== 'same';
  return {
    method: useNew ? g.newRule : g.rule, percent: useNew ? g.newPercent : g.percent, group: g.tag,
    minMarginPercent: g.minMarginPercent ?? settings.minMarginPercent,
  };
}

export const ROUNDING = ['cents', 'end-99', 'end-95', 'whole'];
export const FEE_REGIONS = ['AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'ON', 'PE', 'QC', 'SK', 'YT'];

/** "12.5" / 12.5 -> 1250. Returns null for anything that is not a clean non-negative amount. */
export function toCents(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return Math.round(Number(s) * 100);
}
export const fromCents = (c) => (c / 100).toFixed(2);

/**
 * Pick the supplier cost from Novexco's price rows for one product.
 * @returns {{action:'set'|'hold', costCents?:number, unit?:string, basis?:string, flags:string[], detail:object}}
 */
export function decideCost(rows, settings, { shopCurrency = 'CAD' } = {}) {
  const flags = [];
  const hold = (...f) => ({ action: 'hold', flags: [...flags, ...f], detail });
  const detail = {};
  if (!rows || rows.length === 0) return hold('not-priced-by-novexco');
  if (rows.some((r) => r.responseWarning)) return hold('response-warning');
  const withError = rows.find((r) => r.error);
  if (withError) { detail.error = withError.error; return hold('novexco-price-error'); }

  const single = rows.filter((r) => r.scaleLevel === 1);
  if (rows.some((r) => r.scaleLevel === null)) return hold('quantity-tier-unreadable');
  if (single.length === 0) return hold('no-single-unit-price');
  if (single.length > 1) return hold('price-returned-twice');
  if (rows.length > 1) flags.push('volume-tiers'); // we use the 1-unit price
  const r = single[0];
  detail.unit = r.unit;
  detail.netPrice = r.netPriceRaw;

  if (!r.currency) return hold('currency-missing');
  if (r.currency !== shopCurrency) return hold(`currency:${r.currency}`);
  if (!r.unit) return hold('unit-missing');
  if (r.unit !== 'EA') flags.push(`priced-per:${r.unit}`);

  const net = toCents(r.netPriceRaw);
  if (net === null) return hold('net-price-unreadable');
  if (net === 0) return hold('net-price-zero');
  // Absent PROMO/CONTRACT (as in Novexco's sample) = none. Present but unreadable = hold.
  const promo = r.promoPriceRaw === null ? 0 : toCents(r.promoPriceRaw);
  const contract = r.contractPriceRaw === null ? 0 : toCents(r.contractPriceRaw);
  if (promo === null) return hold('promo-price-unreadable');
  if (contract === null) return hold('contract-price-unreadable');

  let base = net, basis = 'regular';
  if (contract > 0) { base = contract; basis = 'contract'; }           // docs: contract overrides net and promo
  else if (promo > 0 && settings.usePromoPrice) { base = promo; basis = 'promo'; }
  else if (promo > 0) flags.push('promo-not-used');

  let fees = 0;
  if (settings.feeRegion) {
    const mine = (r.fees || []).filter((f) => f.regionCode === settings.feeRegion);
    const seen = new Set();
    for (const f of mine) {
      if (seen.has(f.fee)) return hold('fee-returned-twice');
      seen.add(f.fee);
      const a = toCents(f.amountRaw);
      if (a === null) return hold('fee-unreadable');
      if (f.unit && f.unit !== r.unit) return hold('fee-unit-differs');
      fees += a;
    }
    if (fees > 0) flags.push('fee-included');
  }
  detail.basis = basis;
  detail.baseCents = base;
  detail.feeCents = fees;
  return { action: 'set', costCents: base + fees, unit: r.unit, basis, flags, detail };
}

/** Round UP to the chosen ending, so rounding never lowers your margin. */
export function roundUp(cents, rounding) {
  const c = Math.ceil(cents);
  if (rounding === 'whole') return Math.ceil(c / 100) * 100;
  const end = rounding === 'end-99' ? 99 : rounding === 'end-95' ? 95 : null;
  if (end === null) return c;
  let p = Math.floor(c / 100) * 100 + end;
  if (p < c) p += 100;
  return p;
}

export const marginPercent = (price, cost) => (price > 0 ? ((price - cost) / price) * 100 : null);

/**
 * Selling price for one product.
 * @returns {{action:'set'|'keep'|'hold', priceCents?:number, marginPct?:number, flags:string[]}}
 */
export function decidePrice({ costCents, currentPriceCents, sku, settings, tags = [] }) {
  const flags = [];
  const o = settings.overrides?.[sku];
  const rule = ruleFor(tags, settings, { isNew: currentPriceCents === null || currentPriceCents === undefined });
  if (rule.group && !o) flags.push(`rule-group:${rule.group}`);
  const min = Number(rule.minMarginPercent) || 0;
  const currentMargin = currentPriceCents === null ? null : marginPercent(currentPriceCents, costCents);
  if (currentMargin !== null && currentMargin < min) flags.push('current-price-below-minimum-margin');

  if (!o && rule.method === 'keep') return { action: 'keep', priceCents: currentPriceCents, marginPct: currentMargin, flags: [...flags, 'group-keep'] };
  if (o?.type === 'keep') return { action: 'keep', priceCents: currentPriceCents, marginPct: currentMargin, flags: [...flags, 'manual-keep'] };

  let price;
  if (o?.type === 'fixed') {
    price = toCents(o.price);
    if (!price) return { action: 'hold', flags: [...flags, 'manual-price-unreadable'] };
    flags.push('manual-price');
    if (marginPercent(price, costCents) < min && !o.belowMinimumOk) {
      return { action: 'hold', priceCents: price, marginPct: marginPercent(price, costCents), flags: [...flags, 'manual-price-below-minimum-margin'] };
    }
  } else {
    const p = Number(rule.percent);
    if (rule.percent === null || rule.percent === '' || !Number.isFinite(p) || p <= 0) return { action: 'hold', flags: [...flags, 'no-pricing-rule'] };
    if (rule.method === 'margin') {
      if (p >= 95) return { action: 'hold', flags: [...flags, 'no-pricing-rule'] };
      price = roundUp(costCents / (1 - p / 100), settings.rounding);
    } else {
      price = roundUp(costCents * (1 + p / 100), settings.rounding);
    }
    if (marginPercent(price, costCents) < min) {
      return { action: 'hold', priceCents: price, marginPct: marginPercent(price, costCents), flags: [...flags, 'below-minimum-margin'] };
    }
  }
  if (currentPriceCents && Math.abs(price - currentPriceCents) / currentPriceCents * 100 > Number(settings.maxChangePercent || 25)) {
    flags.push('big-price-change');
  }
  return { action: 'set', priceCents: price, marginPct: marginPercent(price, costCents), flags };
}
