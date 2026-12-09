// Management screen + scheduler. Start with: node src/web/server.js
// Required secret settings (in the hosting provider, never in code):
//   ADMIN_PASSWORD, SHOPIFY_*, NOVEXCO_*  (see .env.example)

import { createServer } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import busboy from 'busboy';
import { ConnectorService } from '../service.js';
import { startScheduler, nextRunAt, ALLOWED_INTERVALS } from '../scheduler.js';
import { WAREHOUSES } from '../stock/warehouses.js';
import { templateCsv } from '../import/sheet.js';
import { SUPPLIER_FIELDS } from '../import/plan.js';
import { ROUNDING, FEE_REGIONS, MAX_GROUPS, toCents } from '../pricing/rules.js';
import { Auth } from './auth.js';
import * as V from './views.js';

const MAX_BODY = 32 * 1024;
const MAX_UPLOAD = 5 * 1024 * 1024;

export function createApp({ service, auth, secureCookies = true, log = () => {} }) {
  const flashes = new Map(); // sessionId -> flash (one-shot)

  const cookie = (req, name) => {
    for (const part of (req.headers.cookie || '').split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === name) return v.join('=');
    }
    return null;
  };
  const setSessionCookie = (res, id, maxAge) => res.setHeader('Set-Cookie',
    `sid=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureCookies ? '; Secure' : ''}`);

  const send = (res, status, body, type = 'text/html; charset=utf-8') => {
    res.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...(secureCookies ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
    });
    res.end(body);
  };
  const redirect = (res, to) => { res.writeHead(303, { Location: to, 'Cache-Control': 'no-store' }); res.end(); };

  const readForm = (req) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error('Form too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });

  const readUpload = (req) => new Promise((resolve, reject) => {
    let bb;
    try { bb = busboy({ headers: req.headers, limits: { fileSize: MAX_UPLOAD, files: 1, fields: 5 } }); }
    catch { return reject(new Error('Upload not understood')); }
    const fields = {}; let file = null; let tooBig = false;
    bb.on('field', (k, v) => { fields[k] = v; });
    bb.on('file', (name, stream, info) => {
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('limit', () => { tooBig = true; });
      stream.on('end', () => { file = { name: String(info.filename || 'upload.csv').slice(0, 120), text: Buffer.concat(chunks).toString('utf8') }; });
    });
    bb.on('close', () => (tooBig ? reject(new Error('File is larger than 5 MB')) : resolve({ fields, file })));
    bb.on('error', reject);
    req.pipe(bb);
  });

  async function recentImports() {
    try {
      const files = (await readdir(join(service.dir, 'imports'))).filter((f) => f.endsWith('.json')).sort().reverse().slice(0, 10);
      return Promise.all(files.map(async (f) => JSON.parse(await readFile(join(service.dir, 'imports', f), 'utf8'))));
    } catch { return []; }
  }

  const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';

  async function latestPlan() {
    const st = await service.state();
    if (!st.lastPreviewId) return null;
    try { return await service.getPlan(st.lastPreviewId); } catch { return null; }
  }

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://local');
    const path = url.pathname;
    try {
      if (req.method === 'GET' && path === '/healthz') return send(res, 200, 'ok', 'text/plain');
      if (req.method === 'GET' && path === '/style.css') return send(res, 200, V.CSS, 'text/css');

      if (path === '/login') {
        if (req.method === 'GET') return send(res, 200, V.loginPage());
        if (req.method === 'POST') {
          const f = await readForm(req);
          const r = auth.login(clientIp(req), f.get('password'));
          await service.audit.write({ type: 'login', ok: r.ok });
          if (!r.ok) return send(res, 401, V.loginPage(r.reason));
          setSessionCookie(res, r.id, 12 * 3600);
          return redirect(res, '/');
        }
      }

      const sid = cookie(req, 'sid');
      const session = auth.session(sid);
      if (!session) return redirect(res, '/login');
      const csrf = session.csrf;
      const flash = flashes.get(sid); flashes.delete(sid);
      const setFlash = (kind, text) => flashes.set(sid, { kind, text });

      if (req.method === 'POST' && path === '/import') {
        let up;
        try { up = await readUpload(req); } catch (e) { setFlash('bad', e.message); return redirect(res, '/import'); }
        if (!auth.checkCsrf(session, up.fields.csrf)) return send(res, 403, 'Form expired. Go back and reload the page.', 'text/plain');
        if (!up.file || !up.file.text.trim()) { setFlash('bad', 'Choose a CSV file to upload.'); return redirect(res, '/import'); }
        try {
          const plan = await service.importPreview({ fileName: up.file.name, text: up.file.text });
          return redirect(res, `/import/${plan.id}`);
        } catch (e) { setFlash('bad', `Import preview failed: ${e.message}`); return redirect(res, '/import'); }
      }

      if (req.method === 'POST') {
        const f = await readForm(req);
        if (!auth.checkCsrf(session, f.get('csrf'))) return send(res, 403, 'Form expired. Go back and reload the page.', 'text/plain');

        if (path === '/logout') { auth.logout(sid); setSessionCookie(res, '', 0); return redirect(res, '/login'); }

        if (path === '/preview') {
          try { const p = await service.preview({ trigger: 'manual' }); return redirect(res, `/preview/${p.runId}`); }
          catch (e) { setFlash('bad', `Preview failed: ${e.message}`); return redirect(res, '/'); }
        }

        const m = path.match(/^\/apply\/([\w-]+)$/);
        if (m) {
          const by = (f.get('approvedBy') || '').trim();
          if (f.get('confirm') !== 'yes' || !by) { setFlash('bad', 'Tick the box and enter your name to approve.'); return redirect(res, `/preview/${m[1]}`); }
          try {
            const r = await service.apply(m[1], { approvedBy: by });
            setFlash(r.failed.length ? 'warn' : 'ok', `${r.applied.length} written, ${r.failed.length} failed.`);
          } catch (e) { setFlash('bad', `Not applied: ${e.message}`); }
          return redirect(res, `/preview/${m[1]}`);
        }

        const im = path.match(/^\/import\/(imp-[\w-]+)\/apply$/);
        if (im) {
          const by = (f.get('approvedBy') || '').trim();
          if (f.get('confirm') !== 'yes' || !by) { setFlash('bad', 'Tick the box and enter your name to approve.'); return redirect(res, `/import/${im[1]}`); }
          try {
            const r = await service.importApply(im[1], { approvedBy: by });
            setFlash(r.failed.length ? 'warn' : 'ok', `${r.created.length} created as drafts, ${r.updated.length} updated, ${r.skipped.length} skipped, ${r.failed.length} failed.`);
          } catch (e) { setFlash('bad', `Not applied: ${e.message}`); }
          return redirect(res, `/import/${im[1]}`);
        }

        if (path === '/pause' || path === '/resume') {
          const s = await service.settings();
          s.paused = path === '/pause';
          await service.saveSettings(s);
          await service.audit.write({ type: 'settings', changed: [s.paused ? 'paused' : 'resumed'] });
          setFlash('ok', s.paused ? 'Syncing paused.' : 'Schedule resumed.');
          return redirect(res, '/');
        }

        if (path === '/products/exclude' || path === '/products/include') {
          const sku = (f.get('sku') || '').trim().slice(0, 100);
          const s = await service.settings();
          const set = new Set(s.excludedSkus);
          if (path.endsWith('exclude')) set.add(sku); else set.delete(sku);
          s.excludedSkus = [...set].filter(Boolean).sort();
          await service.saveSettings(s);
          await service.audit.write({ type: 'settings', changed: [`${sku} switched ${path.endsWith('exclude') ? 'off' : 'on'}`] });
          setFlash('ok', `${sku} switched ${path.endsWith('exclude') ? 'off' : 'on'}. Takes effect on the next preview.`);
          return redirect(res, '/products');
        }

        if (path === '/products/price') {
          const sku = (f.get('sku') || '').trim().slice(0, 100);
          const type = f.get('type');
          const s = await service.settings();
          const overrides = { ...(s.pricing.overrides || {}) };
          if (!sku) { setFlash('bad', 'Missing SKU.'); return redirect(res, '/products'); }
          if (type === 'fixed') {
            const cents = toCents((f.get('price') || '').trim().replace(/^\$/, ''));
            if (!cents) { setFlash('bad', `Enter a price above 0 for ${sku}, like 12.99.`); return redirect(res, '/products'); }
            overrides[sku] = { type: 'fixed', price: (cents / 100).toFixed(2), belowMinimumOk: f.get('belowMinimumOk') === 'yes' };
          } else if (type === 'keep') overrides[sku] = { type: 'keep' };
          else delete overrides[sku];
          s.pricing.overrides = overrides;
          await service.saveSettings(s);
          await service.audit.write({ type: 'settings', changed: [`${sku} price: ${overrides[sku] ? JSON.stringify(overrides[sku]) : 'use my rule'}`] });
          setFlash('ok', `Saved price setting for ${sku}. Takes effect on the next preview.`);
          return redirect(res, '/products');
        }

        if (path === '/settings') {
          const old = await service.settings();
          const state = await service.state();
          const { settings: s, error } = parseSettingsForm(f, old, state);
          if (error) { setFlash('bad', error); return redirect(res, '/settings'); }
          await service.saveSettings(s);
          await service.audit.write({ type: 'settings', changed: diffKeys(old, s) });
          setFlash('ok', 'Settings saved.');
          return redirect(res, '/settings');
        }
        return send(res, 404, 'Not found', 'text/plain');
      }

      if (req.method === 'GET') {
        if (path === '/') {
          const [settings, state] = [await service.settings(), await service.state()];
          return send(res, 200, V.overviewPage({ settings, state, next: nextRunAt(settings, state), running: service.running, csrf, flash, lastPlan: await latestPlan() }));
        }
        const m = path.match(/^\/preview\/([\w-]+)$/);
        if (m) {
          let plan;
          try { plan = await service.getPlan(m[1]); } catch { return send(res, 404, 'Preview not found', 'text/plain'); }
          return send(res, 200, V.previewPage({ plan, settings: await service.settings(), csrf, flash }));
        }
        if (path === '/import') return send(res, 200, V.importPage({ csrf, flash, recent: await recentImports(), settings: await service.settings() }));
        if (path === '/import/template.csv') {
          res.setHeader('Content-Disposition', 'attachment; filename="novexco-products-template.csv"');
          return send(res, 200, templateCsv(), 'text/csv; charset=utf-8');
        }
        const ip = path.match(/^\/import\/(imp-[\w-]+)$/);
        if (ip) {
          let plan;
          try { plan = await service.getImport(ip[1]); } catch { return send(res, 404, 'Import not found', 'text/plain'); }
          return send(res, 200, V.importPreviewPage({ plan, settings: await service.settings(), csrf, flash }));
        }
        if (path === '/products') return send(res, 200, V.productsPage({ plan: await latestPlan(), settings: await service.settings(), csrf, flash }));
        if (path === '/settings') return send(res, 200, V.settingsPage({ settings: await service.settings(), state: await service.state(), csrf, flash }));
        if (path === '/log') return send(res, 200, V.logPage({ entries: (await service.audit.read({ limit: 300 })).reverse(), csrf, flash }));
      }
      return send(res, 404, 'Not found', 'text/plain');
    } catch (e) {
      log({ level: 'error', msg: 'web error', path, error: e.message });
      return send(res, 500, 'Something went wrong. Check the change log.', 'text/plain');
    }
  };
}

export function parseSettingsForm(f, old, state) {
  const s = structuredClone(old);
  const on = (k) => f.get(k) === 'yes';
  s.dryRun = on('dryRun');
  s.paused = on('paused');
  const codes = WAREHOUSES.map((w) => w.code);
  s.stock.warehouses = f.getAll('warehouses').filter((c) => codes.includes(c));
  if (s.stock.warehouses.length === 0) return { error: 'Choose at least one warehouse.' };
  const buffer = Number(f.get('buffer'));
  if (!Number.isInteger(buffer) || buffer < 0 || buffer > 1000) return { error: 'Buffer must be a whole number from 0 to 1000.' };
  s.stock.buffer = buffer;
  s.stock.emptyMeansZero = on('emptyMeansZero');
  s.stock.syncDropShip = on('syncDropShip');
  s.schedule.mode = f.get('scheduleMode') === 'interval' ? 'interval' : 'off';
  const hours = Number(f.get('everyHours'));
  s.schedule.everyHours = ALLOWED_INTERVALS.includes(hours) ? hours : 4;
  const tag = (f.get('selectionTag') || '').trim();
  const loc = (f.get('locationName') || '').trim();
  if (!tag || !loc) return { error: 'Product tag and location name are required.' };
  s.selectionTag = tag.slice(0, 60);
  s.locationName = loc.slice(0, 100);

  const allowed = SUPPLIER_FIELDS.map((x) => x.key);
  s.supplierFields = f.getAll('supplierFields').filter((k) => allowed.includes(k));

  const pm = f.get('pricingMode');
  if (pm !== null) { // form includes the pricing section
    s.pricing.mode = ['off', 'cost', 'cost-and-price'].includes(pm) ? pm : 'off';
    s.pricing.method = f.get('pricingMethod') === 'margin' ? 'margin' : 'markup';
    const pctRaw = (f.get('pricingPercent') || '').trim();
    if (pctRaw === '') s.pricing.percent = null;
    else {
      const pct = Number(pctRaw);
      const max = s.pricing.method === 'margin' ? 90 : 500;
      if (!(pct > 0 && pct <= max)) return { error: `Percent must be above 0 and at most ${max} for ${s.pricing.method}.` };
      s.pricing.percent = pct;
    }
    s.pricing.rounding = ROUNDING.includes(f.get('pricingRounding')) ? f.get('pricingRounding') : 'cents';
    const minM = Number(f.get('minMarginPercent'));
    if (!(minM >= 0 && minM <= 90)) return { error: 'Minimum margin must be from 0 to 90%.' };
    s.pricing.minMarginPercent = minM;
    const maxC = Number(f.get('maxChangePercent'));
    if (!(maxC >= 1 && maxC <= 500)) return { error: 'The price-change limit must be from 1 to 500%.' };
    s.pricing.maxChangePercent = maxC;
    const fr = f.get('feeRegion') || '';
    s.pricing.feeRegion = FEE_REGIONS.includes(fr) ? fr : '';
    s.pricing.usePromoPrice = on('usePromoPrice');
    const groups = [];
    for (let i = 0; i < MAX_GROUPS; i++) {
      const tag = (f.get(`groupTag${i}`) || '').trim().slice(0, 60);
      if (!tag) continue;
      const rule = ['markup', 'margin', 'keep'].includes(f.get(`groupRule${i}`)) ? f.get(`groupRule${i}`) : 'keep';
      let percent = null;
      if (rule !== 'keep') {
        percent = Number(f.get(`groupPercent${i}`));
        const max = rule === 'margin' ? 90 : 500;
        if (!(percent > 0 && percent <= max)) return { error: `Enter a ${rule} % for products tagged “${tag}” (above 0, at most ${max}).` };
      }
      if (groups.some((g) => g.tag.toLowerCase() === tag.toLowerCase())) return { error: `The tag “${tag}” is listed twice.` };
      let minM = null;
      const minRaw = (f.get(`groupMin${i}`) || '').trim();
      if (minRaw !== '') {
        minM = Number(minRaw);
        if (!(minM >= 0 && minM <= 90)) return { error: `Minimum margin for “${tag}” must be from 0 to 90%.` };
      }
      let newRule = null, newPercent = null;
      const nr = f.get(`groupNewRule${i}`);
      if (['markup', 'margin'].includes(nr)) {
        newPercent = Number(f.get(`groupNewPercent${i}`));
        const nmax = nr === 'margin' ? 90 : 500;
        if (!(newPercent > 0 && newPercent <= nmax)) return { error: `Enter the new-product ${nr} % for “${tag}” (above 0, at most ${nmax}).` };
        newRule = nr;
      }
      groups.push({ tag, rule, percent, minMarginPercent: minM, newRule, newPercent });
    }
    s.pricing.groups = groups;
  }

  const wantAuto = on('autoApply');
  const by = (f.get('autoApplyBy') || '').trim().slice(0, 60);
  if (wantAuto && !old.autoApply.enabled) {
    if (s.dryRun) return { error: 'Turn dry run off before turning on automatic updates.' };
    if (!state.manualApplySucceeded) return { error: 'Approve at least one update by hand before turning on automatic updates.' };
    if (!by) return { error: 'Enter your name to turn on automatic updates.' };
    s.autoApply = { enabled: true, approvedBy: by, approvedAt: new Date().toISOString() };
  } else if (!wantAuto) {
    s.autoApply = { enabled: false, approvedBy: null, approvedAt: null };
  }
  if (s.dryRun) s.autoApply = { enabled: false, approvedBy: null, approvedAt: null };
  return { settings: s };
}

function diffKeys(a, b) {
  const out = [];
  const walk = (x, y, p) => {
    for (const k of new Set([...Object.keys(x || {}), ...Object.keys(y || {})])) {
      const vx = x?.[k], vy = y?.[k];
      if (vx && vy && typeof vx === 'object' && !Array.isArray(vx)) walk(vx, vy, `${p}${k}.`);
      else if (JSON.stringify(vx) !== JSON.stringify(vy)) out.push(`${p}${k}: ${JSON.stringify(vx)} → ${JSON.stringify(vy)}`);
    }
  };
  walk(a, b, '');
  return out.length ? out : ['(no change)'];
}

// ---- start ----
if (import.meta.url === `file://${process.argv[1]}`) {
  const log = (o) => console.log(JSON.stringify({ at: new Date().toISOString(), ...o }));
  const service = new ConnectorService({ log });
  const auth = new Auth(process.env.ADMIN_PASSWORD);
  const secureCookies = process.env.INSECURE_LOCAL_COOKIES !== 'yes';
  const port = Number(process.env.PORT || 3000);
  createServer(createApp({ service, auth, secureCookies, log })).listen(port, () => log({ msg: `listening on ${port}` }));
  startScheduler(service, { log, setStateKey: (p) => service.updateState(p) });
  // Fail fast at start-up if settings can't be read.
  service.settings().catch((e) => { log({ level: 'error', msg: e.message }); process.exit(1); });
}
