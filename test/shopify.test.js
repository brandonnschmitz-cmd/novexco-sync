// Shopify side, tested against a FAKE Shopify (no real store). Response shapes follow
// the 2026-10 GraphQL Admin API docs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ShopifyClient, API_VERSION } from '../src/shopify/graphql.js';
import { findLocation, loadSelectedVariants } from '../src/shopify/inventory.js';
import { buildStockPlan } from '../src/sync/plan.js';
import { applyStockPlan } from '../src/sync/apply.js';
import { AuditLog } from '../src/audit.js';
import { DEFAULT_STOCK_SETTINGS } from '../src/stock/rules.js';

const CFG = { shop: 'test-store', clientId: 'cid', clientSecret: 'csecret' };
const noSleep = async () => {};
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), headers: { get: () => null } });
const TOKEN = res(200, { access_token: 'shpat_x', scope: 'read_products,read_locations,read_inventory,write_inventory', expires_in: 86399 });
const cost = (avail = 1900) => ({ cost: { throttleStatus: { maximumAvailable: 2000, currentlyAvailable: avail, restoreRate: 100 } } });

function fakeShopify(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/admin/oauth/access_token')) return TOKEN;
    return handler(JSON.parse(init.body), calls);
  };
  return { client: new ShopifyClient(CFG, { fetch, sleep: noSleep }), calls };
}

test('signs in with client credentials and calls the 2026-10 GraphQL endpoint', async () => {
  const { client, calls } = fakeShopify(() => res(200, { data: { ok: true }, extensions: cost() }));
  await client.request('{ shop { name } }');
  assert.equal(calls[0].url, 'https://test-store.myshopify.com/admin/oauth/access_token');
  const form = new URLSearchParams(calls[0].init.body);
  assert.equal(form.get('grant_type'), 'client_credentials');
  assert.equal(form.has('scope'), false, 'docs: do not send scope');
  assert.equal(calls[1].url, `https://test-store.myshopify.com/admin/api/${API_VERSION}/graphql.json`);
  assert.equal(calls[1].init.headers['X-Shopify-Access-Token'], 'shpat_x');
  assert.deepEqual(client.scopes, ['read_products', 'read_locations', 'read_inventory', 'write_inventory']);
});

test('reuses the token until near expiry', async () => {
  let t = 0;
  const calls = [];
  const fetch = async (url) => { calls.push(url); return url.includes('oauth') ? TOKEN : res(200, { data: {}, extensions: cost() }); };
  const c = new ShopifyClient(CFG, { fetch, sleep: noSleep, now: () => t });
  await c.request('{a}'); await c.request('{a}');
  t = 86399_000 - 60_000; await c.request('{a}');
  assert.equal(calls.filter((u) => u.includes('oauth')).length, 2);
});

test('retries THROTTLED and 5xx, fails clearly on other GraphQL errors', async () => {
  const replies = [res(200, { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] }), res(502, ''), res(200, { data: { x: 1 }, extensions: cost() })];
  const { client } = fakeShopify(() => replies.shift());
  assert.deepEqual(await client.request('{x}'), { x: 1 });
  const { client: c2 } = fakeShopify(() => res(200, { errors: [{ message: 'bad', extensions: { code: 'ACCESS_DENIED' } }] }));
  await assert.rejects(() => c2.request('{x}'), /Shopify returned errors/);
});

test('waits when the cost bucket is low', async () => {
  const sleeps = [];
  const fetch = async (url) => (url.includes('oauth') ? TOKEN : res(200, { data: {}, extensions: cost(10) }));
  const c = new ShopifyClient(CFG, { fetch, sleep: async (ms) => sleeps.push(ms) });
  await c.request('{a}');
  await c.request('{a}', {}, { expectedCost: 300 });
  assert.ok(sleeps[0] >= 2900, `slept ${sleeps[0]}`);
});

test('location must match exactly once', async () => {
  const { client } = fakeShopify(() => res(200, { data: { locations: { nodes: [{ id: 'gid://shopify/Location/1', name: 'Novexco (supplier)', isActive: true }, { id: 'gid://shopify/Location/2', name: 'Novexco (supplier) old', isActive: true }] } }, extensions: cost() }));
  assert.equal((await findLocation(client, 'Novexco (supplier)')).id, 'gid://shopify/Location/1');
  await assert.rejects(() => findLocation(client, 'Missing'), /not found/);
});

const variantNode = (id, sku, avail, extra = {}) => ({
  id: `gid://shopify/ProductVariant/${id}`, sku, title: 'Default Title',
  product: { id: `gid://shopify/Product/${id}`, title: `Product ${id}`, status: 'DRAFT' },
  inventoryItem: { id: `gid://shopify/InventoryItem/${id}`, tracked: true,
    inventoryLevel: avail === undefined ? null : { id: 'lvl', quantities: [{ name: 'available', quantity: avail }] } },
  ...extra,
});

test('loads tagged variants across pages', async () => {
  const pages = [
    { nodes: [variantNode(1, 'A', 5)], pageInfo: { hasNextPage: true, endCursor: 'c1' } },
    { nodes: [variantNode(2, 'B', undefined)], pageInfo: { hasNextPage: false, endCursor: null } },
  ];
  const seen = [];
  const { client } = fakeShopify((body) => { seen.push(body.variables); return res(200, { data: { productVariants: pages.shift() }, extensions: cost() }); });
  const v = await loadSelectedVariants(client, { tag: 'supplier-novexco', locationId: 'L' });
  assert.equal(v.length, 2);
  assert.equal(seen[0].q, 'tag:"supplier-novexco"');
  assert.equal(seen[1].after, 'c1');
  assert.equal(v[0].currentAvailable, 5);
  assert.equal(v[1].stockedAtLocation, false);
  assert.equal(v[1].currentAvailable, null);
});

// ---------- plan ----------
const V = (sku, cur, extra = {}) => ({ variantId: `v-${sku}`, sku, title: sku, productStatus: 'DRAFT', inventoryItemId: `ii-${sku}`, tracked: true, stockedAtLocation: cur !== null, currentAvailable: cur, ...extra });
const NX = (code, qty, extra = {}) => ({ code, status: '', statusPlant: '', drop: false, warehouses: [{ code: '2913', quantityRaw: qty }], ...extra });

test('plan: changes, unchanged, held, and problems are separated', async () => {
  const variants = [V('A', 5), V('B', 3), V('C', 4), V('D', 1), V('D', 2), V('E', null), V('F', 0, { tracked: false }), V('', 0), V('G', 9)];
  const fetched = [];
  const plan = await buildStockPlan({
    variants, settings: DEFAULT_STOCK_SETTINGS, runId: 'r1',
    fetchNovexco: async (codes) => {
      fetched.push(...codes);
      return { products: new Map([['A', NX('A', '8')], ['B', NX('B', '3')], ['C', NX('C', '')]]), missing: ['G'], duplicates: [], warnings: [] };
    },
  });
  assert.deepEqual(fetched.sort(), ['A', 'B', 'C', 'G'], 'ambiguous/untracked/unstocked/no-SKU are not even asked for');
  assert.deepEqual(plan.changes.map((c) => [c.sku, c.from, c.to]), [['A', 5, 8]]);
  assert.deepEqual(plan.unchanged.map((c) => c.sku), ['B']);
  assert.deepEqual(plan.held.map((h) => h.sku).sort(), ['C', 'G']);
  const types = plan.problems.map((p) => p.type).sort();
  assert.deepEqual(types, ['ambiguous-sku', 'no-sku', 'not-stocked-at-novexco-location', 'not-tracked']);
});

test('plan: a Novexco failure stops the run (no zeroing)', async () => {
  await assert.rejects(() => buildStockPlan({ variants: [V('A', 5)], settings: DEFAULT_STOCK_SETTINGS, runId: 'r', fetchNovexco: async () => { throw new Error('Novexco HTTP 503'); } }), /503/);
});

// ---------- apply ----------
async function tmpAudit() { return new AuditLog(join(await mkdtemp(join(tmpdir(), 'nx-')), 'audit.log')); }
const PLAN = () => ({ runId: 'r1', createdAt: new Date().toISOString(), changes: [{ sku: 'A', variant: { variantId: 'v-A' }, inventoryItemId: 'ii-A', from: 5, to: 8 }] });

test('apply refuses in dry-run, without approval, or with a stale plan', async () => {
  const audit = await tmpAudit();
  await assert.rejects(() => applyStockPlan({ shopify: {}, plan: PLAN(), locationId: 'L', audit, approvedBy: 'Owner', dryRun: true }), /Dry-run/);
  await assert.rejects(() => applyStockPlan({ shopify: {}, plan: PLAN(), locationId: 'L', audit, approvedBy: null, dryRun: false }), /approved/);
  const old = { ...PLAN(), createdAt: new Date(Date.now() - 3 * 3600_000).toISOString() };
  await assert.rejects(() => applyStockPlan({ shopify: {}, plan: old, locationId: 'L', audit, approvedBy: 'Owner', dryRun: false }), /2 hours/);
  assert.deepEqual(await audit.read(), []);
});

test('apply sends compare-and-swap + idempotency key and logs old/new', async () => {
  const bodies = [];
  const { client } = fakeShopify((body) => { bodies.push(body); return res(200, { data: { inventorySetQuantities: { inventoryAdjustmentGroup: { changes: [] }, userErrors: [] } }, extensions: cost() }); });
  const audit = await tmpAudit();
  const r = await applyStockPlan({ shopify: client, plan: PLAN(), locationId: 'L', audit, approvedBy: 'Owner', dryRun: false });
  assert.equal(r.applied.length, 1);
  const b = bodies[0];
  assert.match(b.query, /@idempotent\(key: \$key\)/);
  assert.ok(b.variables.key.length >= 32);
  assert.deepEqual(b.variables.input.quantities, [{ inventoryItemId: 'ii-A', locationId: 'L', quantity: 8, changeFromQuantity: 5 }]);
  assert.equal(b.variables.input.name, 'available');
  const log = await audit.read();
  assert.deepEqual(log.filter((e) => e.type === 'stock-set').map((e) => [e.sku, e.old, e.new]), [['A', 5, 8]]);
  assert.ok(!JSON.stringify(log).includes('csecret') && !JSON.stringify(log).includes('shpat_'));
});

test('apply records Shopify rejections (e.g. stock changed since preview)', async () => {
  const { client } = fakeShopify(() => res(200, { data: { inventorySetQuantities: { inventoryAdjustmentGroup: null, userErrors: [{ code: 'CHANGE_FROM_QUANTITY_STALE', field: ['input'], message: 'stale' }] } }, extensions: cost() }));
  const audit = await tmpAudit();
  const r = await applyStockPlan({ shopify: client, plan: PLAN(), locationId: 'L', audit, approvedBy: 'Owner', dryRun: false });
  assert.equal(r.applied.length, 0);
  assert.match(r.failed[0].error, /CHANGE_FROM_QUANTITY_STALE/);
  assert.ok((await audit.read()).some((e) => e.type === 'apply-rejected'));
});

test('retried mutation reuses the same idempotency key', async () => {
  const keys = [];
  const replies = [res(503, ''), res(200, { data: { inventorySetQuantities: { inventoryAdjustmentGroup: { changes: [] }, userErrors: [] } }, extensions: cost() })];
  const { client } = fakeShopify((body) => { keys.push(body.variables.key); return replies.shift(); });
  await applyStockPlan({ shopify: client, plan: PLAN(), locationId: 'L', audit: await tmpAudit(), approvedBy: 'Owner', dryRun: false });
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
});
