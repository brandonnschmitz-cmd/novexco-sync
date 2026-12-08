// Tests use Novexco's published sample response (verbatim) plus SYNTHETIC responses
// built to the documented field list. Synthetic XML is NOT real Novexco output.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildInventoryRequest, redactRequest } from '../src/novexco/request.js';
import { parseInventoryResponse, NovexcoResponseError, toNumberOrNull } from '../src/novexco/response.js';
import { decideStock } from '../src/stock/rules.js';
import { RateLimiter } from '../src/ratelimit.js';
import { NovexcoClient } from '../src/novexco/client.js';

const SAMPLE = readFileSync(new URL('./fixtures/novexco-sample-response.xml', import.meta.url), 'utf8');

function synthetic({ message, total, items }) {
  const wh = (w) => `<item><CODE>${w.code}</CODE><NAME>${w.name ?? ''}</NAME>` +
    (w.qty === undefined ? '' : `<QUANTITY>${w.qty}</QUANTITY>`) +
    `<RECEIVINGDATE>${w.date ?? ''}</RECEIVINGDATE></item>`;
  const it = (p) => `<item><PRODUCT_CODE>${p.code}</PRODUCT_CODE><PRODUCT_STATUS>${p.status ?? ''}</PRODUCT_STATUS>` +
    `<PRODUCT_STATUS_PLANT>${p.plant ?? ''}</PRODUCT_STATUS_PLANT><DROP>${p.drop ?? ''}</DROP>` +
    `<WEIGHT>${p.weight ?? ''}</WEIGHT><PRODUCT_MANAGER/><WAREHOUSE>${(p.wh || []).map(wh).join('')}</WAREHOUSE></item>`;
  return `<soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:sap-com:document:sap:rfc:functions">` +
    `<soap-env:Body><urn:Z_SD_INVENTORY_RFCResponse>` +
    (message === undefined ? '' : `<MESSAGE>${message}</MESSAGE>`) +
    (total === undefined ? '' : `<TOTAL>${total}</TOTAL>`) +
    `<RESPONSE>${items.map(it).join('')}</RESPONSE></urn:Z_SD_INVENTORY_RFCResponse></soap-env:Body></soap-env:Envelope>`;
}

// ---------- request ----------
test('request matches Novexco sample structure and element order', () => {
  const xml = buildInventoryRequest({ customer: 'CUST123', password: 'p', products: ['MAT123', 'MAT456'], warehouses: ['2913'], skip: 0, take: 50 });
  const order = ['CUSTOMER', 'PASSWORD', 'SOLDTO', 'BANNERNUMBER', 'LS_PRODUCTS', 'LS_WAREHOUSES', 'SKIP', 'TAKE']
    .map((t) => xml.indexOf(`<${t}`));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order.every((i) => i > 0));
  assert.match(xml, /<urn:Z_SD_INVENTORY_RFC>/);
  assert.match(xml, /<LS_PRODUCTS><item><CODE>MAT123<\/CODE><\/item><item><CODE>MAT456<\/CODE><\/item><\/LS_PRODUCTS>/);
  assert.match(xml, /<SOLDTO\/>/);
  assert.match(xml, /<SKIP>0<\/SKIP><TAKE>50<\/TAKE>/);
});

test('request escapes special characters in the password', () => {
  const xml = buildInventoryRequest({ customer: 'C', password: 'a&b<c>', products: ['X'] });
  assert.match(xml, /<PASSWORD>a&amp;b&lt;c&gt;<\/PASSWORD>/);
});

test('request enforces documented length limits and refuses open-ended queries', () => {
  assert.throws(() => buildInventoryRequest({ customer: '12345678901', password: 'p', products: ['X'] }), /CUSTOMER/);
  assert.throws(() => buildInventoryRequest({ customer: 'C', password: 'p', bannerNumber: '1234', products: ['X'] }), /BANNERNUMBER/);
  assert.throws(() => buildInventoryRequest({ customer: 'C', password: 'p', products: [] }), /product code/);
  assert.throws(() => buildInventoryRequest({ customer: 'C', password: 'p', products: ['X'], take: -1 }), /TAKE/);
});

test('redaction removes customer and password', () => {
  const xml = buildInventoryRequest({ customer: 'SECRETC', password: 'SECRETP', products: ['X'] });
  const r = redactRequest(xml);
  assert.ok(!r.includes('SECRETC') && !r.includes('SECRETP'));
});

// ---------- response ----------
test("parses Novexco's published sample response", () => {
  const r = parseInventoryResponse(SAMPLE);
  assert.equal(r.products.length, 1);
  const p = r.products[0];
  assert.equal(p.code, 'MAT123');
  assert.equal(p.status, '');
  assert.equal(p.drop, false);
  assert.equal(p.weight, 0.5);
  assert.deepEqual(p.warehouses, [{ code: 'WH001', name: 'Main Warehouse', quantityRaw: '100', receivingDate: null }]);
  assert.equal(r.total, null, 'TOTAL absent in sample -> null, not 0');
  assert.equal(r.hasWarning, false);
});

test('handles prefix differences (soap: vs soap-env:)', () => {
  const r = parseInventoryResponse(SAMPLE.replaceAll('soap-env:', 'soap:').replace('xmlns:soap-env', 'xmlns:soap'));
  assert.equal(r.products[0].code, 'MAT123');
});

test('single and multiple items both become lists', () => {
  const r = parseInventoryResponse(synthetic({ total: 2, items: [
    { code: 'A', wh: [{ code: '2913', qty: 5 }] },
    { code: 'B', wh: [{ code: '2913', qty: 1 }, { code: '2915', qty: 9 }] },
  ] }));
  assert.equal(r.products.length, 2);
  assert.equal(r.products[1].warehouses.length, 2);
  assert.equal(r.total, 2);
});

test('SOAP fault and garbage raise errors (never an empty result)', () => {
  const fault = `<soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/"><soap-env:Body><soap-env:Fault><faultcode>soap-env:Server</faultcode><faultstring>boom</faultstring></soap-env:Fault></soap-env:Body></soap-env:Envelope>`;
  assert.throws(() => parseInventoryResponse(fault), (e) => e instanceof NovexcoResponseError && e.details.faultstring === 'boom');
  assert.throws(() => parseInventoryResponse('<html>Gateway error'), NovexcoResponseError);
  assert.throws(() => parseInventoryResponse(''), NovexcoResponseError);
  assert.throws(() => parseInventoryResponse('<a/>'), NovexcoResponseError);
});

test('non-empty MESSAGE is a warning', () => {
  const r = parseInventoryResponse(synthetic({ message: 'Partial data', items: [] }));
  assert.equal(r.hasWarning, true);
});

test('numbers: missing/blank/odd text never become 0', () => {
  assert.equal(toNumberOrNull(''), null);
  assert.equal(toNumberOrNull(undefined), null);
  assert.equal(toNumberOrNull('abc'), null);
  assert.equal(toNumberOrNull('-1'), null);
  assert.equal(toNumberOrNull('0'), 0);
  assert.equal(toNumberOrNull('12.50'), 12.5);
});

// ---------- stock rules ----------
const prod = (wh, extra = {}) => ({ code: 'A', status: '', statusPlant: '', drop: false, warehouses: wh, ...extra });

test('counts Calgary only by default; other warehouses ignored, not added', () => {
  const d = decideStock(prod([{ code: '2913', quantityRaw: '7' }, { code: '2915', quantityRaw: '100' }]));
  assert.equal(d.action, 'set');
  assert.equal(d.quantity, 7);
  assert.deepEqual(d.detail.ignored, [{ code: '2915', quantityRaw: '100' }]);
});

test('explicit "0" sets zero', () => {
  assert.equal(decideStock(prod([{ code: '2913', quantityRaw: '0' }])).quantity, 0);
});

test('empty quantity holds by default; becomes 0 only if setting turned on', () => {
  const p = prod([{ code: '2913', quantityRaw: '' }]);
  assert.equal(decideStock(p).action, 'hold');
  assert.equal(decideStock(p, { emptyMeansZero: true }).quantity, 0);
});

test('missing warehouse, missing quantity, odd quantity, duplicate warehouse all hold', () => {
  for (const wh of [
    [{ code: '2915', quantityRaw: '5' }],
    [{ code: '2913', quantityRaw: null }],
    [{ code: '2913', quantityRaw: '5.5' }],
    [{ code: '2913', quantityRaw: 'N/A' }],
    [{ code: '2913', quantityRaw: '5' }, { code: '2913', quantityRaw: '5' }],
  ]) {
    const d = decideStock(prod(wh));
    assert.equal(d.action, 'hold', JSON.stringify(wh));
    assert.equal(d.quantity, null);
  }
});

test('drop-ship held unless enabled; response warning always holds', () => {
  const p = prod([{ code: '2913', quantityRaw: '5' }], { drop: true });
  assert.equal(decideStock(p).action, 'hold');
  assert.equal(decideStock(p, { syncDropShip: true }).quantity, 5);
  assert.equal(decideStock(prod([{ code: '2913', quantityRaw: '5' }]), {}, { hasWarning: true }).action, 'hold');
});

test('buffer subtracts but never goes negative; listed warehouse counted once', () => {
  const p = prod([{ code: '2913', quantityRaw: '2' }, { code: '2915', quantityRaw: '10' }]);
  assert.equal(decideStock(p, { buffer: 3 }).quantity, 0);
  assert.equal(decideStock(p, { warehouses: ['2913', '2913', '2915'] }).quantity, 12);
});

test('status codes are flagged, not acted on', () => {
  const d = decideStock(prod([{ code: '2913', quantityRaw: '4' }], { status: 'Z1' }));
  assert.equal(d.quantity, 4);
  assert.deepEqual(d.flags, ['status-unknown:Z1']);
});

// ---------- rate limiter ----------
test('rate limiter never allows more than the limit per window', async () => {
  let t = 0;
  const lim = new RateLimiter({ limit: 3, windowMs: 1000, now: () => t, sleep: async (ms) => { t += ms; } });
  const times = [];
  for (let i = 0; i < 7; i++) { await lim.acquire(); times.push(t); }
  for (let i = 3; i < times.length; i++) assert.ok(times[i] - times[i - 3] >= 1000);
});

// ---------- client (fake network) ----------
const CFG = { baseUrl: 'https://example.invalid/qa', subscriptionKey: 'k', customer: 'C', password: 'P', requestsPerMinute: 35 };
const fakeRes = (status, body, headers = {}) => ({ ok: status >= 200 && status < 300, status, text: async () => body, headers: { get: (h) => headers[h.toLowerCase()] } });
const noSleep = async () => {};

test('client refuses http:// and rate settings above 40', () => {
  assert.throws(() => new NovexcoClient({ ...CFG, baseUrl: 'http://nvx.example/qa' }), /https/);
  assert.throws(() => new NovexcoClient({ ...CFG, requestsPerMinute: 41 }), /40/);
});

test('client sends key header + XML, retries 429/503, then succeeds', async () => {
  const calls = [];
  const replies = [fakeRes(429, ''), fakeRes(503, ''), fakeRes(200, SAMPLE)];
  const c = new NovexcoClient(CFG, { sleep: noSleep, fetch: async (url, init) => { calls.push({ url, init }); return replies.shift(); } });
  const r = await c.inventory(['MAT123']);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, 'https://example.invalid/qa/inventory-request');
  assert.equal(calls[0].init.headers['Ocp-Apim-Subscription-Key'], 'k');
  assert.match(calls[0].init.headers['Content-Type'], /text\/xml/);
  assert.ok(r.products.has('MAT123'));
  assert.deepEqual(r.missing, []);
});

test('client gives up after max attempts with an error (never empty stock)', async () => {
  const c = new NovexcoClient(CFG, { sleep: noSleep, maxAttempts: 2, fetch: async () => fakeRes(503, '') });
  await assert.rejects(() => c.inventory(['MAT123']), /HTTP 503/);
});

test('client does not retry 400 and error does not contain credentials', async () => {
  let n = 0;
  const c = new NovexcoClient(CFG, { sleep: noSleep, fetch: async () => { n++; return fakeRes(400, '<x>'); } });
  await assert.rejects(() => c.inventory(['MAT123']), (e) => { assert.ok(!JSON.stringify({ m: e.message, d: e.details }).includes('P"')); return /HTTP 400/.test(e.message); });
  assert.equal(n, 1);
});

test('client network errors are retried then reported', async () => {
  const c = new NovexcoClient(CFG, { sleep: noSleep, maxAttempts: 2, fetch: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(() => c.inventory(['MAT123']), /Network error/);
});

test('client reports codes that did not come back as missing', async () => {
  const c = new NovexcoClient(CFG, { sleep: noSleep, fetch: async () => fakeRes(200, SAMPLE) });
  const r = await c.inventory(['MAT123', 'NOPE1']);
  assert.deepEqual(r.missing, ['NOPE1']);
});

test('client follows pages using TOTAL and batches codes', async () => {
  const bodies = [];
  const pages = [
    synthetic({ total: 3, items: [{ code: 'A', wh: [] }, { code: 'B', wh: [] }] }),
    synthetic({ total: 3, items: [{ code: 'C', wh: [] }] }),
  ];
  const c = new NovexcoClient(CFG, { sleep: noSleep, pageSize: 2, batchSize: 10, fetch: async (u, init) => { bodies.push(init.body); return fakeRes(200, pages.shift()); } });
  const r = await c.inventory(['A', 'B', 'C']);
  assert.equal(bodies.length, 2);
  assert.match(bodies[1], /<SKIP>2<\/SKIP><TAKE>2<\/TAKE>/);
  assert.deepEqual([...r.products.keys()].sort(), ['A', 'B', 'C']);
});

test('client treats a product returned twice as ambiguous', async () => {
  const c = new NovexcoClient(CFG, { sleep: noSleep, fetch: async () => fakeRes(200, synthetic({ total: 2, items: [{ code: 'A', wh: [] }, { code: 'A', wh: [] }] })) });
  const r = await c.inventory(['A']);
  assert.deepEqual(r.duplicates, ['A']);
  assert.equal(r.products.has('A'), false);
  assert.deepEqual(r.missing, []);
});
