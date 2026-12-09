// Pricing: GetPrice request/response (incl. a real QA reply), cost and price rules,
// price plan, apply with compare-and-swap, and the end-to-end preview -> approve flow.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPriceRequest, parsePriceResponse } from '../src/novexco/price.js';
import { NovexcoClient } from '../src/novexco/client.js';
import { decideCost, decidePrice, roundUp, toCents, DEFAULT_PRICING_SETTINGS } from '../src/pricing/rules.js';
import { buildPricePlan } from '../src/sync/prices.js';
import { ShopifyClient } from '../src/shopify/graphql.js';
import { ConnectorService, autoApplyBlockers } from '../src/service.js';
import { parseSettingsForm } from '../src/web/server.js';
import { previewPage, settingsPage, productsPage } from '../src/web/views.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';

const fx = (n) => readFile(new URL(`./fixtures/${n}`, import.meta.url), 'utf8');
const S = (over = {}) => ({ ...DEFAULT_PRICING_SETTINGS, overrides: {}, groups: [], mode: 'cost-and-price', method: 'markup', percent: 40, rounding: 'cents', minMarginPercent: 15, ...over });
const row = (over = {}) => ({ material: 'A', scaleLevel: 1, scaleLevelRaw: '1.0', netPrice: 10, netPriceRaw: '10.0', currency: 'CAD', unit: 'EA', promoPriceRaw: '0.0', contractPriceRaw: '0.0', fees: [], error: null, ...over });

test('request follows Novexco sample order and escapes values', () => {
  const xml = buildPriceRequest({ customer: 'C1', password: 'p<&', materials: ['133', 'X'] });
  assert.match(xml, /<urn:Z_SD_PRICE><CUSTOMER>C1<\/CUSTOMER><PASSWORD>p&lt;&amp;<\/PASSWORD><LANGUAGE\/><SOLDTO\/><MATERIALS><item><MATERIAL_NUMBER>133<\/MATERIAL_NUMBER><\/item><item><MATERIAL_NUMBER>X<\/MATERIAL_NUMBER><\/item><\/MATERIALS><\/urn:Z_SD_PRICE>/);
  assert.throws(() => buildPriceRequest({ customer: 'C', password: 'p', materials: [] }), /At least one/);
  assert.throws(() => buildPriceRequest({ customer: 'C'.repeat(11), password: 'p', materials: ['1'] }), /CUSTOMER/);
});

test('parses the real QA reply (2026-12-09): prices, not-found error', async () => {
  const r = parsePriceResponse(await fx('novexco-qa-price-2026-12-09.xml'));
  assert.equal(r.hasWarning, false);
  assert.deepEqual(r.rows.map((x) => [x.material, x.netPrice, x.unit, x.currency]), [['42', 20, 'EA', 'CAD'], ['133', 30.09, 'EA', 'CAD'], ['158', 31.99, 'BTE', 'CAD']]);
  assert.equal(r.rows[0].promoPrice, 0);
  assert.deepEqual(r.rows[0].fees, []);
  assert.equal(r.errors[0].material, 'NOT-A-REAL-CODE');
  assert.match(r.errors[0].error, /could not be found/);
});

test('parses real fees: padded amounts, English region names', async () => {
  const r = parsePriceResponse(await fx('novexco-qa-price-fees-2026-12-09.xml'));
  const withFee = r.rows.find((x) => x.fees.length);
  const ab = withFee.fees.find((f) => f.regionCode === 'AB');
  assert.equal(ab.region, 'AB-Alberta');
  assert.equal(ab.amount, 3);
  assert.equal(ab.fee, 'ZECO-Eco-fees');
  assert.ok(r.rows.some((x) => x.unit === 'PAK'));
  assert.match(r.errors[0].error, /not yet been priced/);
});

test('faults and bad XML throw', () => {
  assert.throws(() => parsePriceResponse(''), /Empty/);
  assert.throws(() => parsePriceResponse('<x'), /not valid XML/);
  assert.throws(() => parsePriceResponse('<e:Envelope xmlns:e="s"><e:Body><e:Fault><faultcode>x</faultcode><faultstring>bad</faultstring></e:Fault></e:Body></e:Envelope>'), /fault/);
});

test('client prices(): GetPrice URL, code normalization, errors and missing', async () => {
  let url, body;
  const c = new NovexcoClient({ baseUrl: 'https://nx.invalid/qa', subscriptionKey: 'k', customer: 'C', password: 'P', requestsPerMinute: 35 }, {
    sleep: async () => {},
    fetch: async (u, init) => { url = u; body = init.body; return { ok: true, status: 200, headers: { get: () => null }, text: () => fx('novexco-qa-price-2026-12-09.xml') }; },
  });
  const r = await c.prices(['000000000000000133', '42', 'NOT-A-REAL-CODE', '999']);
  assert.equal(url, 'https://nx.invalid/qa/GetPrice');
  assert.match(body, /<MATERIAL_NUMBER>133<\/MATERIAL_NUMBER>/);
  assert.equal(r.products.get('000000000000000133')[0].netPrice, 30.09);
  assert.equal(r.products.get('42')[0].netPrice, 20);
  assert.match(r.errors.get('NOT-A-REAL-CODE'), /could not be found/);
  assert.deepEqual(r.missing, ['999']);
});

test('cost: regular price; contract overrides; promo only when allowed; fee added', () => {
  assert.equal(decideCost([row()], S()).costCents, 1000);
  assert.equal(decideCost([row({ contractPriceRaw: '8.50', promoPriceRaw: '7.00' })], S()).costCents, 850);
  const promo = decideCost([row({ promoPriceRaw: '7.00' })], S());
  assert.equal(promo.costCents, 1000);
  assert.ok(promo.flags.includes('promo-not-used'));
  assert.equal(decideCost([row({ promoPriceRaw: '7.00' })], S({ usePromoPrice: true })).costCents, 700);
  const fee = [{ fee: 'ZECO-Eco-fees', regionCode: 'AB', amountRaw: '0.50', unit: 'EA' }, { fee: 'ZECO-Eco-fees', regionCode: 'BC', amountRaw: '0.70', unit: 'EA' }];
  assert.equal(decideCost([row({ fees: fee })], S()).costCents, 1050);
  assert.equal(decideCost([row({ fees: fee })], S({ feeRegion: '' })).costCents, 1000);
});

test('cost: anything unclear holds, never 0', () => {
  const h = (rows, s = S()) => decideCost(rows, s).flags.at(-1);
  assert.equal(decideCost([], S()).action, 'hold');
  assert.equal(h([row({ netPriceRaw: '0.0' })]), 'net-price-zero');
  assert.equal(h([row({ netPriceRaw: '' })]), 'net-price-unreadable');
  assert.equal(h([row({ currency: 'USD' })]), 'currency:USD');
  assert.equal(h([row({ scaleLevel: 6 })]), 'no-single-unit-price');
  assert.equal(h([row(), row()]), 'price-returned-twice');
  assert.equal(h([row({ error: 'x' })]), 'novexco-price-error');
  assert.equal(h([row({ responseWarning: true })]), 'response-warning');
  assert.equal(h([row({ fees: [{ fee: 'F', regionCode: 'AB', amountRaw: 'abc', unit: 'EA' }] })]), 'fee-unreadable');
  assert.equal(h([row({ fees: [{ fee: 'F', regionCode: 'AB', amountRaw: '1', unit: 'EA' }, { fee: 'F', regionCode: 'AB', amountRaw: '1', unit: 'EA' }] })]), 'fee-returned-twice');
  const tiers = decideCost([row(), row({ scaleLevel: 6, netPriceRaw: '9.0' })], S());
  assert.equal(tiers.costCents, 1000);
  assert.ok(tiers.flags.includes('volume-tiers'));
  assert.ok(decideCost([row({ unit: 'BTE' })], S()).flags.includes('priced-per:BTE'));
});

test('rounding always goes up', () => {
  assert.equal(roundUp(1234, 'cents'), 1234);
  assert.equal(roundUp(1234.2, 'cents'), 1235);
  assert.equal(roundUp(1234, 'end-99'), 1299);
  assert.equal(roundUp(1299, 'end-99'), 1299);
  assert.equal(roundUp(1200, 'end-95'), 1295);
  assert.equal(roundUp(1296, 'end-95'), 1395);
  assert.equal(roundUp(1201, 'whole'), 1300);
  assert.equal(roundUp(1200, 'whole'), 1200);
});

test('price: markup, margin, minimum margin, overrides, big change', () => {
  const d = (o) => decidePrice({ costCents: 1000, currentPriceCents: 1400, sku: 'A', settings: S(), ...o });
  assert.equal(d().priceCents, 1400);
  assert.equal(d({ settings: S({ method: 'margin' }) }).priceCents, 1667);
  assert.equal(d({ settings: S({ rounding: 'end-99' }) }).priceCents, 1499);
  assert.deepEqual(d({ settings: S({ percent: null }) }).flags, ['no-pricing-rule']);
  assert.equal(d({ settings: S({ percent: 10 }) }).action, 'hold'); // 9.1% margin < 15%
  assert.equal(d({ settings: S({ overrides: { A: { type: 'fixed', price: '19.99' } } }) }).priceCents, 1999);
  assert.equal(d({ settings: S({ overrides: { A: { type: 'fixed', price: '10.50' } } }) }).action, 'hold');
  assert.equal(d({ settings: S({ overrides: { A: { type: 'fixed', price: '10.50', belowMinimumOk: true } } }) }).action, 'set');
  assert.equal(d({ settings: S({ overrides: { A: { type: 'keep' } } }) }).action, 'keep');
  assert.ok(d({ currentPriceCents: 900 }).flags.includes('big-price-change'));
  assert.ok(d({ currentPriceCents: 1050 }).flags.includes('current-price-below-minimum-margin'));
});

test('owner defaults: 40% margin, round to .99, minimum 40%, ink & toner left alone', () => {
  const d = { ...DEFAULT_PRICING_SETTINGS, mode: 'cost-and-price' };
  assert.equal(d.mode === 'cost-and-price' && DEFAULT_PRICING_SETTINGS.mode, 'off'); // still off until switched on
  const p = decidePrice({ costCents: 1000, currentPriceCents: null, sku: 'A', settings: d });
  assert.equal(p.priceCents, 1699); // 10.00 / 0.60 = 16.67 -> 16.99
  assert.ok(p.marginPct >= 40 && p.marginPct <= 45);
  const big = decidePrice({ costCents: 18689, currentPriceCents: null, sku: 'A', settings: d });
  assert.equal(big.priceCents, 31199); // 186.89 / 0.60 = 311.48 -> 311.99
  const ink = decidePrice({ costCents: 1000, currentPriceCents: 1500, sku: 'T', settings: d, tags: ['Ink-Toner', 'supplier-novexco'] });
  assert.equal(ink.action, 'keep');
  assert.ok(ink.flags.includes('group-keep'));
});

test('tag groups: own margin/markup and minimum; per-product override still wins', () => {
  const settings = S({ method: 'margin', percent: 40, minMarginPercent: 40, groups: [{ tag: 'ink-toner', rule: 'margin', percent: 25, minMarginPercent: 20 }, { tag: 'paper', rule: 'keep' }] });
  const ink = decidePrice({ costCents: 1000, currentPriceCents: null, sku: 'T', settings, tags: ['ink-toner'] });
  assert.equal(ink.priceCents, 1334); // 10 / 0.75
  assert.ok(ink.flags.includes('rule-group:ink-toner'));
  assert.equal(decidePrice({ costCents: 1000, currentPriceCents: 1200, sku: 'P', settings, tags: ['paper'] }).action, 'keep');
  assert.equal(decidePrice({ costCents: 1000, currentPriceCents: null, sku: 'X', settings, tags: [] }).priceCents, 1667);
  const withOverride = { ...settings, overrides: { T: { type: 'fixed', price: '19.99' } } };
  assert.equal(decidePrice({ costCents: 1000, currentPriceCents: null, sku: 'T', settings: withOverride, tags: ['ink-toner'] }).priceCents, 1999);
  const noPct = { ...settings, groups: [{ tag: 'ink-toner', rule: 'margin', percent: null }] };
  assert.deepEqual(decidePrice({ costCents: 1000, currentPriceCents: null, sku: 'T', settings: noPct, tags: ['ink-toner'] }).flags.at(-1), 'no-pricing-rule');
});

test('settings form: tag groups', () => {
  const base = { dryRun: 'yes', warehouses: '2913', buffer: '0', selectionTag: 't', locationName: 'l', minMarginPercent: '40', maxChangePercent: '25', pricingMode: 'cost-and-price', pricingMethod: 'margin', pricingPercent: '40', pricingRounding: 'end-99' };
  const f = (o) => parseSettingsForm(new URLSearchParams({ ...base, ...o }), structuredClone(DEFAULT_SETTINGS), {});
  const r = f({ groupTag0: 'ink-toner', groupRule0: 'margin', groupPercent0: '25', groupMin0: '20', groupTag1: '', groupRule1: 'margin', groupTag2: 'paper', groupRule2: 'keep' });
  assert.deepEqual(r.settings.pricing.groups, [{ tag: 'ink-toner', rule: 'margin', percent: 25, minMarginPercent: 20, newRule: null, newPercent: null }, { tag: 'paper', rule: 'keep', percent: null, minMarginPercent: null, newRule: null, newPercent: null }]);
  const n = f({ groupTag0: 'ink-toner', groupRule0: 'keep', groupMin0: '13', groupNewRule0: 'markup', groupNewPercent0: '15' });
  assert.deepEqual(n.settings.pricing.groups, [{ tag: 'ink-toner', rule: 'keep', percent: null, minMarginPercent: 13, newRule: 'markup', newPercent: 15 }]);
  assert.match(f({ groupTag0: 'x', groupRule0: 'keep', groupNewRule0: 'markup', groupNewPercent0: '' }).error, /new-product markup/);
  assert.match(f({ groupTag0: 'ink-toner', groupRule0: 'margin', groupPercent0: '' }).error, /Enter a margin %/);
  assert.match(f({ groupTag0: 'a', groupRule0: 'keep', groupTag1: 'A', groupRule1: 'keep' }).error, /twice/);
  assert.deepEqual(f({}).settings.pricing.groups, []);
});

const V = (sku, price, cost) => ({ variantId: `v-${sku}`, productId: `p-${sku}`, sku, title: `Item ${sku}`, productStatus: 'ACTIVE', price, cost });
const nx = (map, extra = {}) => async () => ({ products: new Map(Object.entries(map).map(([k, r]) => [k, [row({ material: k, ...r })]])), errors: new Map(), missing: [], warnings: [], ...extra });

test('plan: cost-only leaves price; change/unchanged/held; failure throws', async () => {
  const variants = [V('A', '14.00', '9.00'), V('B', '20.00', '10.0'), V('C', '5.00', null)];
  const fetchPrices = nx({ A: {}, B: {} }, { missing: ['C'] });
  const p1 = await buildPricePlan({ variants, fetchPrices, settings: S({ mode: 'cost' }), shopCurrency: 'CAD' });
  assert.deepEqual(p1.changes.map((c) => [c.sku, c.cost, c.price]), [['A', { from: '9.00', to: '10.00' }, { from: '14.00', to: '14.00' }]]);
  assert.deepEqual(p1.unchanged.map((c) => c.sku), ['B']);
  assert.deepEqual(p1.held.map((h) => [h.sku, h.reasons]), [['C', ['not-returned-by-novexco']]]);

  const p2 = await buildPricePlan({ variants, fetchPrices, settings: S(), shopCurrency: 'CAD' });
  assert.deepEqual(p2.changes.map((c) => [c.sku, c.price.to]).sort(), [['A', '14.00'], ['B', '14.00']]);
  assert.equal(p2.changes.find((c) => c.sku === 'B').flags.includes('big-price-change'), true);

  const off = await buildPricePlan({ variants, fetchPrices: () => { throw new Error('no'); }, settings: S({ mode: 'off' }), shopCurrency: 'CAD' });
  assert.equal(off.changes.length, 0);
  await assert.rejects(buildPricePlan({ variants, fetchPrices: async () => { throw new Error('Novexco down'); }, settings: S(), shopCurrency: 'CAD' }), /Novexco down/);
});

test('plan: duplicate SKUs are skipped for pricing', async () => {
  const p = await buildPricePlan({ variants: [V('A', '1.00', null), { ...V('A', '1.00', null), variantId: 'other' }], fetchPrices: nx({ A: {} }), settings: S(), shopCurrency: 'CAD' });
  assert.equal(p.changes.length + p.held.length + p.unchanged.length, 0);
});

// ---- end to end through the service with fake Shopify + fake Novexco ----
const jres = (b) => ({ ok: true, status: 200, text: async () => JSON.stringify(b), headers: { get: () => null } });
const ext = { cost: { throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 1900, restoreRate: 100 } } };

function world({ priced = { A: '10.00' }, shop = { A: { price: '12.00', cost: '9.00' } } } = {}) {
  const writes = [];
  const shopify = new ShopifyClient({ shop: 's', clientId: 'c', clientSecret: 'x' }, {
    sleep: async () => {},
    fetch: async (url, init) => {
      if (url.includes('oauth')) return jres({ access_token: 't', scope: '', expires_in: 86399 });
      const { query, variables } = JSON.parse(init.body);
      if (query.includes('locations(')) return jres({ data: { locations: { nodes: [{ id: 'L', name: 'Novexco (supplier)', isActive: true }] } }, extensions: ext });
      if (query.includes('shop {')) return jres({ data: { shop: { currencyCode: 'CAD' } }, extensions: ext });
      if (query.includes('productVariants(')) return jres({ data: { productVariants: { pageInfo: { hasNextPage: false }, nodes: Object.entries(shop).map(([sku, v]) => ({
        id: `v-${sku}`, sku, title: 'Default Title', price: v.price, product: { id: `p-${sku}`, title: `Item ${sku}`, status: 'ACTIVE' },
        inventoryItem: { id: `ii-${sku}`, tracked: true, unitCost: v.cost === null ? null : { amount: v.cost }, inventoryLevel: { id: 'l', quantities: [{ name: 'available', quantity: 3 }] } } })) } }, extensions: ext });
      if (query.includes('nodes(ids')) return jres({ data: { nodes: variables.ids.map((id) => { const v = shop[id.slice(2)]; return { id, price: v.price, product: { id: `p-${id.slice(2)}` }, inventoryItem: { unitCost: v.cost === null ? null : { amount: v.cost } } }; }) }, extensions: ext });
      if (query.includes('productVariantsBulkUpdate')) {
        writes.push(variables);
        for (const v of variables.variants) { const s = shop[v.id.slice(2)]; if (v.price) s.price = v.price; if (v.inventoryItem) s.cost = v.inventoryItem.cost; }
        return jres({ data: { productVariantsBulkUpdate: { productVariants: [], userErrors: [] } }, extensions: ext });
      }
      if (query.includes('inventorySetQuantities')) return jres({ data: { inventorySetQuantities: { inventoryAdjustmentGroup: { changes: [] }, userErrors: [] } }, extensions: ext });
      throw new Error('unexpected query ' + query.slice(0, 40));
    },
  });
  const env = (inner) => `<e:Envelope xmlns:e="http://schemas.xmlsoap.org/soap/envelope/"><e:Body>${inner}</e:Body></e:Envelope>`;
  const novexco = new NovexcoClient({ baseUrl: 'https://nx.invalid/qa', subscriptionKey: 'k', customer: 'C', password: 'P', requestsPerMinute: 35 }, {
    sleep: async () => {},
    fetch: async (u) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => u.endsWith('/GetPrice')
      ? env(`<n0:Z_SD_PRICEResponse xmlns:n0="urn:sap-com:document:sap:rfc:functions"><MESSAGE/><RETURN_LIST>${Object.entries(priced).map(([m, p]) => `<item><MATERIAL>${m}</MATERIAL><SCALE_LEVEL>1.0</SCALE_LEVEL><NET_PRICE>${p}</NET_PRICE><CURRENCY_KEY>CAD</CURRENCY_KEY><SCALE_UOM>EA</SCALE_UOM><PROMO_PRICE>0.0</PROMO_PRICE><CONTRACT_PRICE>0.0</CONTRACT_PRICE><FEES/><ERROR/></item>`).join('')}</RETURN_LIST></n0:Z_SD_PRICEResponse>`)
      : env(`<u:Z_SD_INVENTORY_RFCResponse xmlns:u="urn:sap-com:document:sap:rfc:functions"><RESPONSE>${Object.keys(shop).map((c) => `<item><PRODUCT_CODE>${c}</PRODUCT_CODE><PRODUCT_STATUS/><DROP/><WAREHOUSE><item><CODE>2913</CODE><NAME>Calgary</NAME><QUANTITY>3</QUANTITY></item></WAREHOUSE></item>`).join('')}</RESPONSE></u:Z_SD_INVENTORY_RFCResponse>`) }),
  });
  return { shopify, novexco, writes, shop };
}

async function svc(w, pricing) {
  const dir = await mkdtemp(join(tmpdir(), 'nxprice-'));
  const service = new ConnectorService({ dir, shopify: w.shopify, novexco: w.novexco });
  const s = await service.settings();
  s.pricing = { ...s.pricing, method: 'markup', rounding: 'cents', minMarginPercent: 15, groups: [], ...pricing };
  await service.saveSettings(s);
  return service;
}

test('service: pricing off makes no GetPrice call and changes nothing', async () => {
  const w = world();
  const service = await svc(w, { mode: 'off' });
  const plan = await service.preview();
  assert.equal(plan.prices.mode, 'off');
  assert.equal(plan.prices.changes.length, 0);
});

test('service: preview -> approve writes price and cost, logs old/new; dry run blocks', async () => {
  const w = world();
  const service = await svc(w, { mode: 'cost-and-price', percent: 40, rounding: 'end-99' });
  const plan = await service.preview();
  assert.deepEqual(plan.prices.changes.map((c) => [c.sku, c.cost, c.price]), [['A', { from: '9.00', to: '10.00' }, { from: '12.00', to: '14.99' }]]);
  await assert.rejects(service.apply(plan.runId, { approvedBy: 'Owner' }), /Dry-run/);
  assert.equal(w.writes.length, 0);

  const s = await service.settings(); s.dryRun = false; await service.saveSettings(s);
  const r = await service.apply(plan.runId, { approvedBy: 'Owner' });
  assert.equal(r.prices.applied.length, 1);
  assert.deepEqual(w.writes[0], { productId: 'p-A', variants: [{ id: 'v-A', price: '14.99', inventoryItem: { cost: '10.00' } }] });
  const log = await service.audit.read({ limit: 50 });
  const set = log.find((e) => e.type === 'price-set');
  assert.deepEqual([set.old, set.new], [{ price: '12.00', cost: '9.00' }, { price: '14.99', cost: '10.00' }]);
  assert.equal((await service.state()).manualPriceApplySucceeded, true);
});

test('service: a price changed in Shopify after the preview is left alone', async () => {
  const w = world();
  const service = await svc(w, { mode: 'cost-and-price', percent: 40 });
  const s = await service.settings(); s.dryRun = false; await service.saveSettings(s);
  const plan = await service.preview();
  w.shop.A.price = '13.00'; // someone edited it in Shopify
  const r = await service.apply(plan.runId, { approvedBy: 'Owner' });
  assert.equal(r.prices.applied.length, 0);
  assert.match(r.prices.failed[0].error, /changed in Shopify/);
  assert.equal(w.writes.length, 0);
  assert.equal(w.shop.A.price, '13.00');
});

test('service: Novexco price failure keeps stock going and changes no prices', async () => {
  const w = world();
  const realPrices = w.novexco.prices.bind(w.novexco);
  w.novexco.prices = async () => { throw new Error('GetPrice down'); };
  const service = await svc(w, { mode: 'cost-and-price', percent: 40 });
  const plan = await service.preview();
  assert.equal(plan.prices.error, 'GetPrice down');
  assert.equal(plan.prices.changes.length, 0);
  assert.match((await service.state()).lastError.message, /GetPrice down/);
  w.novexco.prices = realPrices;
});

test('auto-apply: price changes need one manual price approval; big changes wait', () => {
  const settings = { ...DEFAULT_SETTINGS, dryRun: false, autoApply: { enabled: true, approvedBy: 'Owner' } };
  const plan = (flags = []) => ({ changes: [], unchanged: [{}], prices: { changes: [{ flags }] } });
  assert.match(autoApplyBlockers(plan(), settings, { manualApplySucceeded: true }).join(), /one approved manual update/);
  assert.deepEqual(autoApplyBlockers(plan(), settings, { manualApplySucceeded: true, manualPriceApplySucceeded: true }), []);
  assert.match(autoApplyBlockers(plan(['big-price-change']), settings, { manualApplySucceeded: true, manualPriceApplySucceeded: true }).join(), /more than your limit/);
});

test('settings form: pricing validation', () => {
  const base = { dryRun: 'yes', warehouses: '2913', buffer: '0', selectionTag: 't', locationName: 'l', minMarginPercent: '15', maxChangePercent: '25' };
  const f = (o) => { const u = new URLSearchParams({ ...base, ...o }); return parseSettingsForm(u, structuredClone(DEFAULT_SETTINGS), {}); };
  const ok = f({ pricingMode: 'cost-and-price', pricingMethod: 'margin', pricingPercent: '35', pricingRounding: 'end-99', feeRegion: 'AB' });
  assert.deepEqual([ok.settings.pricing.mode, ok.settings.pricing.method, ok.settings.pricing.percent, ok.settings.pricing.rounding, ok.settings.pricing.feeRegion], ['cost-and-price', 'margin', 35, 'end-99', 'AB']);
  assert.match(f({ pricingMode: 'cost', pricingMethod: 'margin', pricingPercent: '95' }).error, /at most 90/);
  assert.match(f({ pricingMode: 'cost', minMarginPercent: '-1' }).error, /Minimum margin/);
  assert.equal(f({ pricingMode: 'weird', pricingPercent: '' }).settings.pricing.mode, 'off');
  assert.equal(f({ pricingMode: 'cost', feeRegion: 'ZZ' }).settings.pricing.feeRegion, '');
  assert.equal(f({}).settings.pricing.mode, 'off'); // form without pricing section leaves it alone
});

test('screens show price changes, held reasons, settings and overrides', async () => {
  const w = world({ priced: { A: '10.00', B: '0.0' }, shop: { A: { price: '12.00', cost: null }, B: { price: '5.00', cost: null } } });
  const service = await svc(w, { mode: 'cost-and-price', percent: 40 });
  const plan = await service.preview();
  const settings = await service.settings();
  const html = previewPage({ plan, settings, csrf: 'x' });
  assert.match(html, /Price and cost changes \(1\)/);
  assert.match(html, /\$12\.00 → <strong>\$14\.00<\/strong>/);
  assert.match(html, /Novexco sent a price of 0/);
  assert.match(settingsPage({ settings, state: {}, csrf: 'x' }), /name="pricingPercent"[^>]*value="40"/);
  assert.match(productsPage({ plan, settings, csrf: 'x' }), /Use my rule/);
  assert.ok(toCents('12.5') === 1250 && toCents('-1') === null && toCents('') === null);
});

test('owner ink & toner rule: existing prices kept, NEW ones start at 15% markup', () => {
  const d = { ...DEFAULT_PRICING_SETTINGS, mode: 'cost-and-price' };
  const existing = decidePrice({ costCents: 1000, currentPriceCents: 1200, sku: 'T', settings: d, tags: ['ink-toner'] });
  assert.equal(existing.action, 'keep');
  assert.ok(!existing.flags.includes('current-price-below-minimum-margin')); // 16.7% margin is above ink's 13% floor
  const fresh = decidePrice({ costCents: 1000, currentPriceCents: null, sku: 'T', settings: d, tags: ['ink-toner'] });
  assert.equal(fresh.priceCents, 1199); // 10.00 * 1.15 = 11.50 -> 11.99
  assert.equal(decidePrice({ costCents: 1000, currentPriceCents: null, sku: 'P', settings: d, tags: ['paper'] }).priceCents, 1699);
});

test('import: blank price is worked out from Novexco cost; typed price kept; never guessed', async () => {
  const { readSheet } = await import('../src/import/sheet.js');
  const { buildImportPlan } = await import('../src/import/plan.js');
  const csv = 'novexco_code,title,price,cost,tags\n133,Copy paper,,,\nT1,Toner,,,ink-toner\nM1,Mine,24.99,,\nX1,Unknown,,,\nZ1,Zero,,,\n';
  const sheet = readSheet(csv);
  const settings = { ...structuredClone(DEFAULT_SETTINGS) };
  const prices = {
    products: new Map([['133', [row({ material: '133', netPriceRaw: '30.09' })]], ['T1', [row({ material: 'T1', netPriceRaw: '50.00' })]], ['M1', [row({ material: 'M1', netPriceRaw: '10.00' })]], ['Z1', [row({ material: 'Z1', netPriceRaw: '0.0' })]]]),
    errors: new Map([['X1', 'The requested product could not be found in our database.']]), missing: [], warnings: [],
  };
  const plan = buildImportPlan({ id: 'imp-t', fileName: 'f.csv', rows: sheet.rows, existing: new Map(), novexco: null, prices, settings });
  const by = Object.fromEntries(plan.create.map((c) => [c.code, c]));
  assert.equal(by['133'].data.price, '50.99'); // 30.09 / 0.6 = 50.15 -> 50.99
  assert.equal(by['133'].data.cost, '30.09');
  assert.match(by['133'].priceNote, /margin 41%/);
  assert.equal(by.T1.data.price, '57.99'); // 50 * 1.15 = 57.50 -> 57.99
  assert.match(by.T1.priceNote, /ink-toner/);
  assert.equal(by.M1.data.price, '24.99');
  assert.equal(by.M1.data.cost, '10.00');
  const errs = Object.fromEntries(plan.errors.map((e) => [e.code, e.errors.join()]));
  assert.match(errs.X1, /could not be found/);
  assert.match(errs.Z1, /net-price-zero/);
  const down = buildImportPlan({ id: 'imp-u', fileName: 'f.csv', rows: sheet.rows, existing: new Map(), novexco: null, pricesError: 'Novexco down', settings });
  assert.equal(down.create.map((c) => c.code).join(), 'M1');
  assert.ok(down.errors.every((e) => /Novexco down/.test(e.errors.join())));
});
