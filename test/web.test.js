// Management screen + scheduler, end to end against a FAKE Shopify and FAKE Novexco.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, parseSettingsForm } from '../src/web/server.js';
import { Auth } from '../src/web/auth.js';
import { ConnectorService, autoApplyBlockers } from '../src/service.js';
import { ShopifyClient } from '../src/shopify/graphql.js';
import { NovexcoClient } from '../src/novexco/client.js';
import { nextRunAt } from '../src/scheduler.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';

const PASSWORD = 'correct horse battery staple';
const noSleep = async () => {};
const jres = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body), headers: { get: () => null } });
const cost = { cost: { throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 1900, restoreRate: 100 } } };

function fakes({ shopifyStock = { A: 5, B: 2 }, novexcoQty = { A: '9', B: '2' } } = {}) {
  const writes = [];
  const shopify = new ShopifyClient({ shop: 's', clientId: 'c', clientSecret: 'x' }, {
    sleep: noSleep,
    fetch: async (url, init) => {
      if (url.includes('oauth')) return jres({ access_token: 'shpat_t', scope: 'read_products', expires_in: 86399 });
      const { query, variables } = JSON.parse(init.body);
      if (query.includes('locations(')) return jres({ data: { locations: { nodes: [{ id: 'gid://shopify/Location/9', name: 'Novexco (supplier)', isActive: true }] } }, extensions: cost });
      if (query.includes('productVariants(')) {
        return jres({ data: { productVariants: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: Object.entries(shopifyStock).map(([sku, q], i) => ({
          id: `gid://shopify/ProductVariant/${i}`, sku, title: 'Default Title', product: { id: `p${i}`, title: `Item ${sku}`, status: 'ACTIVE' },
          inventoryItem: { id: `ii-${sku}`, tracked: true, inventoryLevel: { id: 'l', quantities: [{ name: 'available', quantity: q }] } } })) } }, extensions: cost });
      }
      if (query.includes('inventorySetQuantities')) {
        writes.push(variables.input.quantities);
        for (const q of variables.input.quantities) shopifyStock[q.inventoryItemId.slice(3)] = q.quantity;
        return jres({ data: { inventorySetQuantities: { inventoryAdjustmentGroup: { changes: [] }, userErrors: [] } }, extensions: cost });
      }
      throw new Error('unexpected query');
    },
  });
  const novexco = new NovexcoClient({ baseUrl: 'https://nx.invalid/qa', subscriptionKey: 'k', customer: 'C', password: 'P', requestsPerMinute: 35 }, {
    sleep: noSleep,
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () =>
      `<e:Envelope xmlns:e="http://schemas.xmlsoap.org/soap/envelope/"><e:Body><u:Z_SD_INVENTORY_RFCResponse xmlns:u="urn:sap-com:document:sap:rfc:functions"><RESPONSE>${
        Object.entries(novexcoQty).map(([c, q]) => `<item><PRODUCT_CODE>${c}</PRODUCT_CODE><PRODUCT_STATUS/><PRODUCT_STATUS_PLANT/><DROP/><WEIGHT>1</WEIGHT><PRODUCT_MANAGER/><WAREHOUSE><item><CODE>2913</CODE><NAME>Calgary</NAME><QUANTITY>${q}</QUANTITY><RECEIVINGDATE/></item></WAREHOUSE></item>`).join('')
      }</RESPONSE></u:Z_SD_INVENTORY_RFCResponse></e:Body></e:Envelope>` }),
  });
  return { shopify, novexco, writes, shopifyStock };
}

async function startApp(opts) {
  const dir = await mkdtemp(join(tmpdir(), 'nxweb-'));
  const f = fakes(opts);
  const service = new ConnectorService({ dir, shopify: f.shopify, novexco: f.novexco });
  const server = createServer(createApp({ service, auth: new Auth(PASSWORD), secureCookies: false }));
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let sid = null;
  const req = async (path, { method = 'GET', form } = {}) => {
    const r = await fetch(base + path, {
      method, redirect: 'manual',
      headers: { ...(sid ? { cookie: `sid=${sid}` } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    const set = r.headers.get('set-cookie');
    if (set) sid = set.match(/sid=([^;]*)/)[1] || null;
    return { status: r.status, location: r.headers.get('location'), text: await r.text(), headers: r.headers };
  };
  const csrf = async () => (await req('/')).text.match(/name="csrf" value="([^"]+)"/)[1];
  return { service, server, req, csrf, f, close: () => server.close() };
}

test('password rules and lockout', () => {
  assert.throws(() => new Auth('short'), /16 characters/);
  const a = new Auth(PASSWORD);
  for (let i = 0; i < 5; i++) assert.equal(a.login('1.1.1.1', 'nope').ok, false);
  assert.match(a.login('1.1.1.1', PASSWORD).reason, /Too many/);
  assert.equal(a.login('2.2.2.2', PASSWORD).ok, true);
});

test('pages require login; health check does not', async () => {
  const app = await startApp();
  try {
    assert.equal((await app.req('/')).location, '/login');
    assert.equal((await app.req('/settings')).location, '/login');
    assert.equal((await app.req('/healthz')).text, 'ok');
    assert.equal((await app.req('/login', { method: 'POST', form: { password: 'wrong' } })).status, 401);
    const ok = await app.req('/login', { method: 'POST', form: { password: PASSWORD } });
    assert.equal(ok.location, '/');
    const home = await app.req('/');
    assert.match(home.text, /Preview only \(dry run\)/);
    assert.match(home.headers.get('content-security-policy'), /default-src 'none'/);
    assert.ok(!home.text.includes(PASSWORD));
  } finally { app.close(); }
});

test('forms without the CSRF token are refused', async () => {
  const app = await startApp();
  try {
    await app.req('/login', { method: 'POST', form: { password: PASSWORD } });
    assert.equal((await app.req('/pause', { method: 'POST', form: {} })).status, 403);
    assert.equal((await app.req('/pause', { method: 'POST', form: { csrf: 'x'.repeat(32) } })).status, 403);
  } finally { app.close(); }
});

test('full flow: preview in dry run, cannot apply, turn dry run off, approve, written + logged', async () => {
  const app = await startApp();
  try {
    await app.req('/login', { method: 'POST', form: { password: PASSWORD } });
    let csrf = await app.csrf();
    const p = await app.req('/preview', { method: 'POST', form: { csrf } });
    const id = p.location.split('/').pop();
    const page = await app.req(p.location);
    assert.match(page.text, /Stock changes \(1\)/);
    assert.match(page.text, /Dry run is on/);
    assert.doesNotMatch(page.text, /Approve and write/);

    // Applying while dry run is on is refused even if the form is forged.
    await app.req(`/apply/${id}`, { method: 'POST', form: { csrf, confirm: 'yes', approvedBy: 'Owner' } });
    assert.equal(app.f.writes.length, 0);

    // Turn dry run off.
    await app.req('/settings', { method: 'POST', form: { csrf, warehouses: '2913', buffer: '0', scheduleMode: 'off', everyHours: '4', selectionTag: 'supplier-novexco', locationName: 'Novexco (supplier)' } });
    assert.equal((await app.service.settings()).dryRun, false);

    // Approval needs the tick box and a name.
    await app.req(`/apply/${id}`, { method: 'POST', form: { csrf, approvedBy: 'Owner' } });
    assert.equal(app.f.writes.length, 0);
    await app.req(`/apply/${id}`, { method: 'POST', form: { csrf, confirm: 'yes', approvedBy: 'Owner' } });
    assert.deepEqual(app.f.writes, [[{ inventoryItemId: 'ii-A', locationId: 'gid://shopify/Location/9', quantity: 9, changeFromQuantity: 5 }]]);

    // Cannot apply the same preview twice.
    await app.req(`/apply/${id}`, { method: 'POST', form: { csrf, confirm: 'yes', approvedBy: 'Owner' } });
    assert.equal(app.f.writes.length, 1);

    const log = await app.req('/log');
    assert.match(log.text, /Stock for A: 5 → 9/);
    const state = await app.service.state();
    assert.ok(state.lastSuccessAt);
    assert.equal(state.manualApplySucceeded, true);
  } finally { app.close(); }
});

test('switching a product off removes it from the next preview', async () => {
  const app = await startApp();
  try {
    await app.req('/login', { method: 'POST', form: { password: PASSWORD } });
    const csrf = await app.csrf();
    await app.req('/products/exclude', { method: 'POST', form: { csrf, sku: 'A' } });
    const plan = await app.service.preview();
    assert.equal(plan.changes.length, 0);
    assert.deepEqual(plan.excludedSkus, ['A']);
  } finally { app.close(); }
});

test('settings: automatic updates need dry run off, a prior manual success, and a name', () => {
  const base = structuredClone(DEFAULT_SETTINGS);
  const form = (o) => {
    const f = new URLSearchParams({ warehouses: '2913', buffer: '0', scheduleMode: 'interval', everyHours: '4', selectionTag: 't', locationName: 'L', ...o });
    return f;
  };
  assert.match(parseSettingsForm(form({ dryRun: 'yes', autoApply: 'yes', autoApplyBy: 'O' }), base, { manualApplySucceeded: true }).error, /dry run/);
  assert.match(parseSettingsForm(form({ autoApply: 'yes', autoApplyBy: 'O' }), base, {}).error, /by hand/);
  assert.match(parseSettingsForm(form({ autoApply: 'yes' }), base, { manualApplySucceeded: true }).error, /name/);
  const ok = parseSettingsForm(form({ autoApply: 'yes', autoApplyBy: 'Owner' }), base, { manualApplySucceeded: true });
  assert.equal(ok.settings.autoApply.enabled, true);
  assert.match(parseSettingsForm(form({ warehouses: '9999' }), base, {}).error, /warehouse/);
  assert.match(parseSettingsForm(form({ buffer: '-1' }), base, {}).error, /Buffer/);
});

test('auto-apply blockers include the unusual-run safeguards', () => {
  const s = { dryRun: false, autoApply: { enabled: true, approvedBy: 'O' } };
  const ch = (n, to = 1) => Array.from({ length: n }, () => ({ from: 5, to }));
  assert.deepEqual(autoApplyBlockers({ changes: ch(3), unchanged: [] }, s, { manualApplySucceeded: true }), []);
  assert.ok(autoApplyBlockers({ changes: ch(201), unchanged: [] }, s, { manualApplySucceeded: true }).some((r) => /200/.test(r)));
  assert.ok(autoApplyBlockers({ changes: ch(5, 0), unchanged: ch(5) }, s, { manualApplySucceeded: true }).some((r) => /zero/.test(r)));
  assert.ok(autoApplyBlockers({ changes: ch(1), unchanged: [] }, s, {}).some((r) => /manual/.test(r)));
});

test('scheduled run: previews only until automatic updates are approved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nxs-'));
  const f = fakes();
  const service = new ConnectorService({ dir, shopify: f.shopify, novexco: f.novexco });
  const s = await service.settings();
  s.dryRun = false; s.schedule = { mode: 'interval', everyHours: 4 };
  await service.saveSettings(s);
  let r = await service.scheduledRun();
  assert.equal(r.applied, false);
  assert.equal(f.writes.length, 0);

  await service.updateState({ manualApplySucceeded: true });
  s.autoApply = { enabled: true, approvedBy: 'Owner', approvedAt: new Date().toISOString() };
  await service.saveSettings(s);
  r = await service.scheduledRun();
  assert.equal(r.applied, true);
  assert.equal(f.writes.length, 1);

  s.paused = true; await service.saveSettings(s);
  assert.deepEqual(await service.scheduledRun(), { skipped: 'paused' });
});

test('scheduler timing', () => {
  const on = { schedule: { mode: 'interval', everyHours: 4 }, paused: false };
  assert.equal(nextRunAt({ ...on, schedule: { mode: 'off' } }, {}), null);
  assert.equal(nextRunAt({ ...on, paused: true }, {}), null);
  assert.equal(nextRunAt(on, {}, 1000), 1000);
  const last = '2026-12-09T00:00:00.000Z';
  assert.equal(nextRunAt(on, { lastScheduledRunAt: last }, Date.parse(last)), Date.parse(last) + 4 * 3600_000);
});

test('a Novexco outage records an error and changes nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nxe-'));
  const f = fakes();
  const broken = new NovexcoClient({ baseUrl: 'https://nx.invalid/qa', subscriptionKey: 'k', customer: 'C', password: 'P', requestsPerMinute: 35 },
    { sleep: noSleep, maxAttempts: 2, fetch: async () => ({ ok: false, status: 503, text: async () => '', headers: { get: () => null } }) });
  const service = new ConnectorService({ dir, shopify: f.shopify, novexco: broken });
  await assert.rejects(() => service.preview(), /503/);
  const st = await service.state();
  assert.equal(st.lastError.during, 'preview');
  assert.equal(f.writes.length, 0);
});
