// Tests from a REAL reply of Novexco's QA system (2026-12-09), staff names removed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseInventoryResponse } from '../src/novexco/response.js';
import { decideStock, DEFAULT_STOCK_SETTINGS } from '../src/stock/rules.js';
import { NovexcoClient, normalizeCode } from '../src/novexco/client.js';

const REAL = readFileSync(new URL('./fixtures/novexco-qa-response-2026-12-09.xml', import.meta.url), 'utf8');

test('reads the real reply: trailing spaces, TOTAL, empty MESSAGE, extra fields', () => {
  const r = parseInventoryResponse(REAL);
  assert.equal(r.total, 74553);
  assert.equal(r.hasWarning, false);
  assert.equal(r.products.length, 2);
  assert.equal(r.products[0].weight, 0.71);
  assert.equal(r.products[1].warehouses.find((w) => w.code === '2913').quantityRaw, '24.000');
});

test('real quantities: "24.000" -> 24; SAP negative "85009.000-" -> 0 with a flag; AC not flagged; DF flagged', () => {
  const [p42, p133] = parseInventoryResponse(REAL).products;
  const d42 = decideStock(p42, DEFAULT_STOCK_SETTINGS);
  assert.equal(d42.action, 'set');
  assert.equal(d42.quantity, 0);
  assert.deepEqual(d42.flags, ['negative-at-novexco:2913=85009.000-']);
  const d133 = decideStock(p133, DEFAULT_STOCK_SETTINGS);
  assert.equal(d133.quantity, 24);
  assert.deepEqual(d133.flags, ['status-unknown:DF']);
});

test('negative in one warehouse does not cancel another when several are counted', () => {
  const [p42] = parseInventoryResponse(REAL).products;
  assert.equal(decideStock(p42, { ...DEFAULT_STOCK_SETTINGS, warehouses: ['2913', '2915'] }).quantity, 26);
});

test('codes: 133 and 000000000000000133 are the same material', () => {
  assert.equal(normalizeCode('000000000000000133'), '133');
  assert.equal(normalizeCode('133'), '133');
  assert.equal(normalizeCode('0'), '0');
  assert.equal(normalizeCode('ab-12'), 'AB-12');
});

test('client: SKU written with leading zeros matches Novexco short-form reply, keyed by the SKU', async () => {
  const reply = REAL.replace('000000000000000133', '133').replace('000000000000000042', '42');
  const c = new NovexcoClient({ baseUrl: 'https://nx.invalid/qa', subscriptionKey: 'k', customer: 'C', password: 'P', requestsPerMinute: 35 },
    { sleep: async () => {}, fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => reply }) });
  const r = await c.inventory(['000000000000000133', '42', '999']);
  assert.deepEqual([...r.products.keys()].sort(), ['000000000000000133', '42']);
  assert.deepEqual(r.missing, ['999']);
});
