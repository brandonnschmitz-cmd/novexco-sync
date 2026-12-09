// Product import, tested against a FAKE Shopify and FAKE Novexco.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSheet, templateCsv, textToHtml } from '../src/import/sheet.js';
import { buildImportPlan } from '../src/import/plan.js';
import { ConnectorService } from '../src/service.js';
import { ShopifyClient } from '../src/shopify/graphql.js';
import { NovexcoClient } from '../src/novexco/client.js';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import { createApp } from '../src/web/server.js';
import { Auth } from '../src/web/auth.js';

const H = 'novexco_code,title,price,cost,description,barcode,weight,weight_unit,vendor,product_type,tags,image_urls';
const csv = (...rows) => [H, ...rows].join('\n');

// ---------- sheet ----------
test('template has every column and its example row is rejected', () => {
  const { rows, fileErrors } = readSheet(templateCsv());
  assert.deepEqual(fileErrors, []);
  assert.match(rows[0].errors.join(), /example row/);
});

test('row checks: money, zero price, barcode, weight, https images, warnings', () => {
  const { rows } = readSheet(csv(
    'A1,Paper,24.99,12.4,"Line one\n\nLine two",061234567890,2.5,lb,Brand,Paper,"a, b",https://x.example/a.jpg|https://x.example/b.jpg',
    'A2,Pens,0,,,,,,,,,',
    'A3,Bad,"$1,000.00",abc,,12AB,heavy,,,,,http://x.example/a.jpg',
    'A4,Cheap,5,6,,,,,,,,',
  ));
  const [a, b, c, d] = rows;
  assert.deepEqual(a.errors, []);
  assert.equal(a.data.price, '24.99');
  assert.equal(a.data.cost, '12.40');
  assert.deepEqual(a.data.weight, { value: 2.5, unit: 'POUNDS' });
  assert.equal(a.data.images.length, 2);
  assert.deepEqual(a.data.tags, ['a', 'b']);
  assert.equal(a.data.descriptionHtml, '<p>Line one</p><p>Line two</p>');
  assert.match(b.errors.join(), /Price is missing or 0/);
  assert.equal(c.data.price, '1000.00');
  assert.ok(c.errors.some((e) => /Cost/.test(e)));
  assert.ok(c.errors.some((e) => /Barcode/.test(e)));
  assert.ok(c.errors.some((e) => /Weight/.test(e)));
  assert.ok(c.errors.some((e) => /https/.test(e)));
  assert.ok(d.warnings.includes('Price is at or below cost'));
});

test('missing required column and too many rows are file errors', () => {
  assert.match(readSheet('title,price\nX,1').fileErrors.join(), /novexco_code/);
  const many = csv(...Array.from({ length: 501 }, (_, i) => `C${i},T,1,,,,,,,,,`));
  assert.match(readSheet(many).fileErrors.join(), /limit/);
});

test('description text is escaped, not treated as HTML', () => {
  assert.equal(textToHtml('<script>x</script> & y'), '<p>&lt;script&gt;x&lt;/script&gt; &amp; y</p>');
});

// ---------- plan ----------
const settings = (o = {}) => ({ ...structuredClone(DEFAULT_SETTINGS), ...o });
const existingVariant = (o = {}) => ({ variantId: 'v1', productId: 'p1', title: 'Old title', descriptionHtml: '<p>Mine</p>', tags: ['supplier-novexco'], hasMedia: false, variantCount: 1, barcode: null, cost: '10.0', weight: null, ...o });

test('plan: new / existing untagged / duplicate in Shopify / duplicate in file / errors', () => {
  const { rows } = readSheet(csv(
    'N1,New,10,5,,,,,,,,',
    'E1,Existing,10,5,,,,,,,,',
    'D1,Dup,10,5,,,,,,,,',
    'F1,In file twice,10,5,,,,,,,,',
    'F1,In file twice,10,5,,,,,,,,',
    'Z1,,10,,,,,,,,,',
  ));
  const existing = new Map([['E1', [existingVariant({ tags: [] })]], ['D1', [existingVariant(), existingVariant({ productId: 'p2' })]]]);
  const nx = { products: new Map([['N1', { code: 'N1', status: '', statusPlant: '', drop: false, warehouses: [{ code: '2913', quantityRaw: '7' }] }]]), missing: [], duplicates: [], warnings: [] };
  const plan = buildImportPlan({ id: 'imp-1', fileName: 'f.csv', rows, existing, novexco: nx, settings: settings() });
  assert.deepEqual(plan.create.map((c) => [c.code, c.initialQuantity]), [['N1', 7]]);
  assert.equal(plan.skipped.length, 2);
  assert.match(plan.skipped.find((s) => s.code === 'E1').reason, /not tagged/);
  assert.match(plan.skipped.find((s) => s.code === 'D1').reason, /2 products/);
  assert.equal(plan.errors.length, 3);
});

test('plan: existing products are only updated for supplier-controlled fields', () => {
  const { rows } = readSheet(csv('E1,New title,99,12,New words,061234567890,,,,,,https://x.example/a.jpg'));
  const existing = new Map([['E1', [existingVariant()]]]);
  const none = buildImportPlan({ id: 'imp-2', fileName: 'f', rows, existing, novexco: null, settings: settings() });
  assert.equal(none.update.length, 0);
  assert.match(none.skipped[0].reason, /no fields/);
  const some = buildImportPlan({ id: 'imp-3', fileName: 'f', rows, existing, novexco: null, settings: settings({ supplierFields: ['description', 'images', 'cost'] }) });
  assert.deepEqual(some.update[0].diffs.map((d) => d.field).sort(), ['cost', 'description', 'images']);
  assert.ok(!some.update[0].diffs.some((d) => d.field === 'title'), 'title not supplier-controlled');
  const withMedia = buildImportPlan({ id: 'imp-4', fileName: 'f', rows, existing: new Map([['E1', [existingVariant({ hasMedia: true })]]]), novexco: null, settings: settings({ supplierFields: ['images'] }) });
  assert.equal(withMedia.update.length, 0, 'images never replace existing photos');
});

test('plan: Novexco unreachable still previews, new products start at 0 as drafts', () => {
  const { rows } = readSheet(csv('N1,New,10,5,,,,,,,,'));
  const plan = buildImportPlan({ id: 'imp-5', fileName: 'f', rows, existing: new Map(), novexco: null, novexcoError: 'Novexco HTTP 503', settings: settings() });
  assert.equal(plan.create[0].initialQuantity, 0);
  assert.equal(plan.novexcoError, 'Novexco HTTP 503');
});

// ---------- end to end through the web screen ----------
const PASSWORD = 'correct horse battery staple';
const jres = (b) => ({ ok: true, status: 200, text: async () => JSON.stringify(b), headers: { get: () => null } });
const cost = { cost: { throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 1900, restoreRate: 100 } } };

function fakeShopify(store) {
  const calls = [];
  const client = new ShopifyClient({ shop: 's', clientId: 'c', clientSecret: 'x' }, { sleep: async () => {}, fetch: async (url, init) => {
    if (url.includes('oauth')) return jres({ access_token: 't', scope: '', expires_in: 86399 });
    const { query, variables } = JSON.parse(init.body);
    calls.push({ query, variables });
    if (query.includes('locations(')) return jres({ data: { locations: { nodes: [{ id: 'gid://shopify/Location/9', name: 'Novexco (supplier)', isActive: true }] } }, extensions: cost });
    if (query.includes('productVariants(')) {
      const skus = [...variables.q.matchAll(/sku:"([^"]+)"/g)].map((m) => m[1]);
      const nodes = store.filter((p) => skus.includes(p.sku)).map((p) => ({ id: p.variantId, sku: p.sku, barcodes: { nodes: p.barcode ? [{ value: p.barcode }] : [] },
        inventoryItem: { id: 'ii', unitCost: p.cost ? { amount: p.cost } : null, measurement: { weight: null } },
        product: { id: p.productId, title: p.title, descriptionHtml: p.descriptionHtml, status: p.status, tags: p.tags, media: { nodes: [] }, variantsCount: { count: 1 } } }));
      return jres({ data: { productVariants: { nodes } }, extensions: cost });
    }
    if (query.includes('productSet(')) {
      if (variables.identifier) {
        const p = store.find((x) => x.productId === variables.identifier.id);
        if (variables.input.descriptionHtml) p.descriptionHtml = variables.input.descriptionHtml;
        if (variables.input.title) p.title = variables.input.title;
        return jres({ data: { productSet: { product: { id: p.productId, title: p.title, status: p.status, variants: { nodes: [] } }, userErrors: [] } }, extensions: cost });
      }
      const v = variables.input.variants[0];
      const p = { productId: `gid://shopify/Product/${store.length + 100}`, variantId: `v${store.length + 100}`, sku: v.sku, title: variables.input.title, status: variables.input.status, tags: variables.input.tags, descriptionHtml: variables.input.descriptionHtml || '', input: variables.input };
      store.push(p);
      return jres({ data: { productSet: { product: { id: p.productId, title: p.title, status: p.status, variants: { nodes: [{ id: p.variantId, sku: p.sku }] } }, userErrors: [] } }, extensions: cost });
    }
    if (query.includes('productVariantsBulkUpdate')) {
      const p = store.find((x) => x.productId === variables.productId);
      const v = variables.variants[0];
      if (v.inventoryItem?.cost) p.cost = v.inventoryItem.cost;
      return jres({ data: { productVariantsBulkUpdate: { productVariants: [{ id: v.id }], userErrors: [] } }, extensions: cost });
    }
    throw new Error('unexpected query');
  } });
  return { client, calls };
}

const novexco = new NovexcoClient({ baseUrl: 'https://nx.invalid/qa', subscriptionKey: 'k', customer: 'C', password: 'P', requestsPerMinute: 35 }, {
  sleep: async () => {},
  fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () =>
    '<e:Envelope xmlns:e="http://schemas.xmlsoap.org/soap/envelope/"><e:Body><u:Z_SD_INVENTORY_RFCResponse xmlns:u="urn:sap-com:document:sap:rfc:functions"><RESPONSE><item><PRODUCT_CODE>N1</PRODUCT_CODE><PRODUCT_STATUS/><PRODUCT_STATUS_PLANT/><DROP/><WEIGHT>1</WEIGHT><PRODUCT_MANAGER/><WAREHOUSE><item><CODE>2913</CODE><NAME>Calgary</NAME><QUANTITY>15</QUANTITY><RECEIVINGDATE/></item></WAREHOUSE></item></RESPONSE></u:Z_SD_INVENTORY_RFCResponse></e:Body></e:Envelope>' }),
});

async function start(store) {
  const dir = await mkdtemp(join(tmpdir(), 'nximp-'));
  const sh = fakeShopify(store);
  const service = new ConnectorService({ dir, shopify: sh.client, novexco });
  const server = createServer(createApp({ service, auth: new Auth(PASSWORD), secureCookies: false }));
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let sid = null;
  const go = async (path, { method = 'GET', form, multipart } = {}) => {
    const headers = sid ? { cookie: `sid=${sid}` } : {};
    let body;
    if (form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
    if (multipart) { const fd = new FormData(); fd.set('csrf', multipart.csrf); fd.set('file', new Blob([multipart.text], { type: 'text/csv' }), 'products.csv'); body = fd; }
    const r = await fetch(base + path, { method, headers, body, redirect: 'manual' });
    const set = r.headers.get('set-cookie'); if (set) sid = set.match(/sid=([^;]*)/)[1];
    return { status: r.status, location: r.headers.get('location'), text: await r.text(), headers: r.headers };
  };
  await go('/login', { method: 'POST', form: { password: PASSWORD } });
  const csrf = (await go('/import')).text.match(/name="csrf" value="([^"]+)"/)[1];
  return { service, go, csrf, sh, close: () => server.close() };
}

test('web import: upload → preview (dry run) → turn dry run off → approve → draft created once', async () => {
  const store = [];
  const app = await start(store);
  try {
    const tpl = await app.go('/import/template.csv');
    assert.match(tpl.headers.get('content-type'), /text\/csv/);
    assert.match(tpl.text, /novexco_code,title,price/);

    const up = await app.go('/import', { method: 'POST', multipart: { csrf: app.csrf, text: csv('N1,Copy paper,24.99,12.40,Bright white,061234567890,22.5,kg,Brand,Paper,,https://img.example/p.jpg') } });
    assert.match(up.location, /^\/import\/imp-/);
    const id = up.location.split('/').pop();
    let page = await app.go(up.location);
    assert.match(page.text, /New draft products \(1\)/);
    assert.match(page.text, /Novexco: 15/);
    assert.match(page.text, /Dry run is on/);

    await app.go(`/import/${id}/apply`, { method: 'POST', form: { csrf: app.csrf, confirm: 'yes', approvedBy: 'Owner' } });
    assert.equal(store.length, 0, 'nothing written while dry run is on');

    const s = await app.service.settings(); s.dryRun = false; await app.service.saveSettings(s);
    await app.go(`/import/${id}/apply`, { method: 'POST', form: { csrf: app.csrf, confirm: 'yes', approvedBy: 'Owner' } });
    assert.equal(store.length, 1);
    const input = store[0].input;
    assert.equal(input.status, 'DRAFT');
    assert.ok(input.tags.includes('supplier-novexco'));
    const v = input.variants[0];
    assert.equal(v.sku, 'N1');
    assert.equal(v.price, '24.99');
    assert.deepEqual(v.barcodes, [{ value: '061234567890' }]);
    assert.deepEqual(v.inventoryItem, { tracked: true, cost: '12.40', measurement: { weight: { value: 22.5, unit: 'KILOGRAMS' } } });
    assert.deepEqual(v.inventoryQuantities, [{ locationId: 'gid://shopify/Location/9', name: 'available', quantity: 15 }]);
    assert.equal(input.files[0].originalSource, 'https://img.example/p.jpg');

    // Same preview cannot be applied twice; a new upload now sees it as existing.
    await app.go(`/import/${id}/apply`, { method: 'POST', form: { csrf: app.csrf, confirm: 'yes', approvedBy: 'Owner' } });
    assert.equal(store.length, 1);
    const again = await app.go('/import', { method: 'POST', multipart: { csrf: app.csrf, text: csv('N1,Copy paper,24.99,12.40,,,,,,,,') } });
    page = await app.go(again.location);
    assert.match(page.text, /New draft products \(0\)/);

    const log = await app.go('/log');
    assert.match(log.text, /Created draft N1/);
  } finally { app.close(); }
});

test('web import: upload without CSRF is refused; bad file shows a clear message', async () => {
  const app = await start([]);
  try {
    assert.equal((await app.go('/import', { method: 'POST', multipart: { csrf: 'nope', text: csv('N1,T,1,,,,,,,,,') } })).status, 403);
    const bad = await app.go('/import', { method: 'POST', multipart: { csrf: app.csrf, text: 'title,price\nx,1' } });
    assert.equal(bad.location, '/import');
    assert.match((await app.go('/import')).text, /Missing column/);
  } finally { app.close(); }
});

test('update: only supplier-controlled fields, skipped if edited in Shopify after the preview', async () => {
  const store = [{ productId: 'p1', variantId: 'v1', sku: 'E1', title: 'Mine', descriptionHtml: '<p>Old</p>', status: 'ACTIVE', tags: ['supplier-novexco'], cost: '10.0' }];
  const app = await start(store);
  try {
    const s = await app.service.settings(); s.dryRun = false; s.supplierFields = ['description', 'cost']; await app.service.saveSettings(s);
    const plan = await app.service.importPreview({ fileName: 'f.csv', text: csv('E1,Their title,50,12,New text,,,,,,,') });
    assert.deepEqual(plan.update[0].diffs.map((d) => d.field).sort(), ['cost', 'description']);
    store[0].descriptionHtml = '<p>Owner edited this</p>'; // edit after preview
    const r = await app.service.importApply(plan.id, { approvedBy: 'Owner' });
    assert.equal(store[0].descriptionHtml, '<p>Owner edited this</p>', 'owner edit kept');
    assert.equal(store[0].cost, '12.00');
    assert.equal(store[0].title, 'Mine', 'title not supplier-controlled');
    assert.ok(r.skipped.some((x) => /description/.test(x.reason)));
  } finally { app.close(); }
});
