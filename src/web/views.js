// HTML for the management screen. Plain server-rendered pages: no browser JavaScript,
// and no secrets are ever placed in a page.

import { WAREHOUSES } from '../stock/warehouses.js';
import { ALLOWED_INTERVALS } from '../scheduler.js';
import { COLUMNS, MAX_ROWS } from '../import/sheet.js';
import { SUPPLIER_FIELDS } from '../import/plan.js';
import { ROUNDING, FEE_REGIONS, MAX_GROUPS } from '../pricing/rules.js';

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const when = (iso) => (iso ? new Date(iso).toLocaleString('en-CA', { timeZone: 'America/Edmonton', dateStyle: 'medium', timeStyle: 'short' }) : '—');

const REASONS = {
  'not-returned-by-novexco': 'Novexco did not return this code',
  'returned-twice-by-novexco': 'Novexco returned this code twice',
  'drop-ship': 'Drop-ship item (Novexco says its stock may not be accurate)',
  'response-warning': 'Novexco sent a warning with this data',
  'quantity-empty': 'Novexco sent a blank quantity',
  'quantity-missing': 'Novexco sent no quantity',
  'warehouse-missing': 'The chosen warehouse was not in Novexco’s reply',
  'warehouse-duplicated': 'A warehouse appeared twice',
  'quantity-not-a-whole-number': 'Quantity was not a whole number',
  'no-warehouses-configured': 'No warehouses are switched on in Settings',
  'status-unknown': 'Novexco product status code (meaning not yet confirmed)',
  'status-blocked': 'Novexco marks this product blocked/discontinued',
  'negative-at-novexco': 'Novexco shows negative stock (more on order than on hand) — set to 0',
  // pricing
  'novexco-price-error': 'Novexco could not price this product',
  'not-priced-by-novexco': 'Novexco returned no price',
  'quantity-tier-unreadable': 'Novexco sent an unreadable quantity tier',
  'no-single-unit-price': 'Novexco sent no price for buying 1',
  'price-returned-twice': 'Novexco sent two prices for buying 1',
  'volume-tiers': 'Novexco has volume prices; the price for buying 1 is used',
  'currency': 'Novexco price is in a different currency from your store',
  'currency-missing': 'Novexco sent no currency',
  'unit-missing': 'Novexco sent no unit for the price',
  'priced-per': 'Novexco prices this per unit — check your product is sold by the same unit',
  'net-price-unreadable': 'Novexco sent an unreadable price',
  'net-price-zero': 'Novexco sent a price of 0',
  'promo-price-unreadable': 'Novexco sent an unreadable promo price',
  'contract-price-unreadable': 'Novexco sent an unreadable contract price',
  'promo-not-used': 'Novexco has a promo price (not used: setting is off)',
  'fee-returned-twice': 'Novexco sent the same fee twice for your province',
  'fee-unreadable': 'Novexco sent an unreadable fee',
  'fee-unit-differs': 'Fee is for a different unit than the price',
  'fee-included': 'Includes Novexco’s eco-fee for your province',
  'no-pricing-rule': 'No markup or margin set in Settings yet',
  'below-minimum-margin': 'Your rule would give less than your minimum margin',
  'manual-price-below-minimum-margin': 'Your manual price is below your minimum margin',
  'manual-price-unreadable': 'Your manual price could not be read',
  'manual-price': 'Your manual price',
  'rule-group': 'Priced by the rule for tag',
  'group-keep': 'Price left alone (rule for its tag)',
  'manual-keep': 'Price kept as is (your choice)',
  'current-price-below-minimum-margin': 'Your current Shopify price is below your minimum margin',
  'big-price-change': 'Big price change (more than your limit) — will not be applied automatically',
};
const PROBLEMS = {
  'no-sku': 'Tagged product has no SKU',
  'ambiguous-sku': 'Same SKU on more than one variant (fix in Shopify)',
  'not-tracked': '“Track quantity” is off in Shopify',
  'not-stocked-at-novexco-location': 'Not stocked at the Novexco location in Shopify',
  'novexco-warning': 'Novexco sent a warning',
  'unexpected-code-from-novexco': 'Novexco returned a code we did not ask for',
};
export const explain = (code) => {
  const [k, ...rest] = String(code).split(':');
  const label = REASONS[k] || PROBLEMS[k] || k;
  return rest.length ? `${label} (${rest.join(':')})` : label;
};

export function layout({ title, body, csrf, flash, nav = true }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Novexco Sync</title>
<link rel="stylesheet" href="/style.css"></head><body>
${nav ? `<header><strong>Novexco Sync</strong><nav>
<a href="/">Overview</a><a href="/import">Add products</a><a href="/products">Products</a><a href="/settings">Settings</a><a href="/log">Change log</a>
<form method="post" action="/logout" class="inline"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="link">Log out</button></form>
</nav></header>` : ''}
<main>${flash ? `<p class="flash ${esc(flash.kind)}">${esc(flash.text)}</p>` : ''}<h1>${esc(title)}</h1>${body}</main></body></html>`;
}

const form = (action, csrf, inner, cls = '') => `<form method="post" action="${action}" class="${cls}"><input type="hidden" name="csrf" value="${esc(csrf)}">${inner}</form>`;

export function loginPage(message) {
  return layout({ title: 'Log in', nav: false, body: `
${message ? `<p class="flash bad">${esc(message)}</p>` : ''}
<form method="post" action="/login"><label>Password <input type="password" name="password" autocomplete="current-password" required autofocus></label>
<button>Log in</button></form>` });
}

export function overviewPage({ settings, state, next, running, csrf, flash, lastPlan }) {
  const mode = settings.dryRun ? '<span class="pill warn">Preview only (dry run)</span>' : '<span class="pill ok">Live: approved changes are written</span>';
  const sched = settings.schedule.mode === 'interval'
    ? `Every ${settings.schedule.everyHours} h${settings.paused ? ' — <strong>paused</strong>' : ''}. Next: ${next ? when(new Date(next).toISOString()) : '—'}`
    : 'Off (runs only when you click the button)';
  const auto = settings.autoApply.enabled && !settings.dryRun ? `On (approved by ${esc(settings.autoApply.approvedBy)}, ${when(settings.autoApply.approvedAt)})` : 'Off — every change waits for your approval';
  const err = state.lastError;
  return layout({ title: 'Overview', csrf, flash, body: `
<section class="grid">
<div class="card"><h2>Mode</h2><p>${mode}</p></div>
<div class="card"><h2>Last successful sync</h2><p>${when(state.lastSuccessAt)}</p></div>
<div class="card"><h2>Schedule</h2><p>${sched}</p></div>
<div class="card"><h2>Automatic updates</h2><p>${auto}</p></div>
</section>
${err ? `<section class="card bad"><h2>Last error</h2><p>${when(err.at)} during ${esc(err.during)}: ${esc(err.message)}</p>
${err.details ? `<pre>${esc(JSON.stringify(err.details, null, 2))}</pre>` : ''}</section>` : ''}
<section class="actions">
${running ? `<p class="flash warn">Running: ${esc(running)}… refresh in a minute.</p>` : form('/preview', csrf, '<button>Check Novexco now (preview)</button>')}
${settings.paused ? form('/resume', csrf, '<button class="secondary">Resume schedule</button>') : form('/pause', csrf, '<button class="secondary">Pause all syncing</button>')}
</section>
${lastPlan ? `<p>Latest preview: <a href="/preview/${esc(lastPlan.runId)}">${when(lastPlan.createdAt)}</a> — ${planCounts(lastPlan)}</p>` : '<p>No preview yet.</p>'}` });
}

const planCounts = (p) => `Stock: ${p.changes.length} to change, ${p.unchanged.length} already correct, ${p.held.length} held, ${p.problems.length} to check`
  + (p.prices && p.prices.mode !== 'off' ? `. Prices: ${p.prices.error ? 'could not be checked' : `${p.prices.changes.length} to change, ${p.prices.unchanged.length} already correct, ${p.prices.held.length} held`}` : '');
const money = (v) => (v === null || v === undefined ? '—' : `$${Number(v).toFixed(2)}`);
const arrow = (ft) => (ft.from === ft.to ? money(ft.from) : `${money(ft.from)} → <strong>${money(ft.to)}</strong>`);

export function previewPage({ plan, settings, csrf, flash }) {
  const rows = (list, f) => list.length ? list.map(f).join('') : '<tr><td colspan="4">None</td></tr>';
  const pr = plan.prices || { mode: 'off', changes: [], unchanged: [], held: [] };
  const ar = plan.applyResult;
  const failedAll = ar ? [...ar.failed, ...(ar.prices?.failed || [])] : [];
  const applied = plan.appliedAt
    ? `<p class="flash ok">Applied ${when(plan.appliedAt)} by ${esc(plan.approvedBy)}: ${ar.applied.length + (ar.prices?.applied.length || 0)} written, ${failedAll.length} failed.</p>` : '';
  const total = plan.changes.length + pr.changes.length;
  const canApply = !plan.appliedAt && total > 0;
  const what = [plan.changes.length ? `${plan.changes.length} stock change${plan.changes.length > 1 ? 's' : ''}` : '', pr.changes.length ? `${pr.changes.length} price/cost change${pr.changes.length > 1 ? 's' : ''}` : ''].filter(Boolean).join(' and ');
  const priceSection = pr.mode === 'off' ? '<p><small>Prices are not checked (Pricing is off in Settings).</small></p>' : `
<h2>Price and cost changes (${pr.changes.length})</h2>
${pr.error ? `<p class="flash bad">Novexco prices could not be checked this time, so no prices or costs will change: ${esc(pr.error)}</p>` : ''}
${pr.mode === 'cost' ? '<p><small>Pricing is set to update “Cost per item” only. Selling prices stay as they are.</small></p>' : ''}
<table><tr><th>SKU</th><th>Product</th><th>Cost per item</th><th>Selling price</th><th>Margin</th></tr>
${pr.changes.length ? pr.changes.map((c) => `<tr><td>${esc(c.sku)}</td><td>${esc(c.variant.title)}<br><small>Novexco ${esc(c.basis)} price per ${esc(c.unit)}${c.flags.length ? '; ' + c.flags.map(explain).map(esc).join('; ') : ''}</small></td><td>${arrow(c.cost)}</td><td>${arrow(c.price)}</td><td>${c.marginPct === null ? '—' : c.marginPct + '%'}</td></tr>`).join('') : '<tr><td colspan="5">None</td></tr>'}</table>
<h2>Prices held — not changed (${pr.held.length})</h2>
<table><tr><th>SKU</th><th>Product</th><th>Why</th></tr>
${pr.held.length ? pr.held.map((h) => `<tr><td>${esc(h.sku)}</td><td>${esc(h.variant?.title)}</td><td>${h.reasons.map(explain).map(esc).join('; ')}${h.detail?.proposed ? ` (would be ${money(h.detail.proposed)}, margin ${h.detail.marginPct}%)` : ''}${h.detail?.error ? `: ${esc(h.detail.error)}` : ''}</td></tr>`).join('') : '<tr><td colspan="3">None</td></tr>'}</table>
<h2>Prices already correct (${pr.unchanged.length})</h2>
<details><summary>Show</summary><table><tr><th>SKU</th><th>Product</th><th>Cost</th><th>Price</th><th>Margin</th></tr>
${pr.unchanged.map((u) => `<tr><td>${esc(u.sku)}</td><td>${esc(u.variant.title)}</td><td>${money(u.cost.to)}</td><td>${money(u.price.to)}</td><td>${u.marginPct === null ? '—' : u.marginPct + '%'}</td></tr>`).join('')}</table></details>`;
  const approve = !canApply ? '' : settings.dryRun
    ? '<p class="flash warn">Dry run is on, so this preview cannot be applied. Turn dry run off in Settings when you are ready.</p>'
    : form(`/apply/${esc(plan.runId)}`, csrf, `<h2>Approve</h2>
<label>Your name <input name="approvedBy" required maxlength="60"></label>
<label class="check"><input type="checkbox" name="confirm" value="yes" required> I have checked these ${what} and want them written to Shopify.</label>
<button>Approve and write to Shopify</button>`, 'card');
  return layout({ title: `Preview ${when(plan.createdAt)}`, csrf, flash, body: `
<p>${planCounts(plan)}. Started by: ${esc(plan.trigger)}.${plan.dryRun ? ' Made in dry-run mode.' : ''}</p>${applied}
${failedAll.length ? `<h2>Failed</h2><table><tr><th>SKU</th><th>Error</th></tr>${failedAll.map((f) => `<tr><td>${esc(f.sku)}</td><td>${esc(f.error)}</td></tr>`).join('')}</table>` : ''}
<h2>Stock changes (${plan.changes.length})</h2>
<table><tr><th>SKU</th><th>Product</th><th>Shopify now</th><th>Would become</th></tr>
${rows(plan.changes, (c) => `<tr><td>${esc(c.sku)}</td><td>${esc(c.variant.title)}${c.flags.length ? `<br><small>${c.flags.map(explain).map(esc).join('; ')}</small>` : ''}</td><td>${c.from}</td><td><strong>${c.to}</strong></td></tr>`)}</table>
${priceSection}
${approve}
<h2>Held — not changed (${plan.held.length})</h2>
<table><tr><th>SKU</th><th>Product</th><th colspan="2">Why</th></tr>
${rows(plan.held, (h) => `<tr><td>${esc(h.sku)}</td><td>${esc(h.variant?.title)}</td><td colspan="2">${h.reasons.map(explain).map(esc).join('; ')}</td></tr>`)}</table>
<h2>To check in Shopify (${plan.problems.length})</h2>
<table><tr><th>SKU</th><th colspan="3">Problem</th></tr>
${rows(plan.problems, (p) => `<tr><td>${esc(p.sku || p.variant?.title || '')}</td><td colspan="3">${esc(explain(p.type))}${p.variants ? ': ' + p.variants.map((v) => esc(v.title)).join(', ') : ''}${p.message ? ': ' + esc(p.message) : ''}</td></tr>`)}</table>
<h2>Already correct (${plan.unchanged.length})</h2>
<details><summary>Show</summary><table><tr><th>SKU</th><th>Product</th><th colspan="2">Stock</th></tr>
${rows(plan.unchanged, (u) => `<tr><td>${esc(u.sku)}</td><td>${esc(u.variant.title)}</td><td colspan="2">${u.quantity}</td></tr>`)}</table></details>` });
}

function overrideForm(sku, settings, csrf) {
  const o = settings.pricing.overrides?.[sku] || {};
  const t = o.type || 'rule';
  return form('/products/price', csrf, `<input type="hidden" name="sku" value="${esc(sku)}">
<select name="type" aria-label="Price for ${esc(sku)}"><option value="rule" ${t === 'rule' ? 'selected' : ''}>Use my rule</option><option value="fixed" ${t === 'fixed' ? 'selected' : ''}>Fixed price</option><option value="keep" ${t === 'keep' ? 'selected' : ''}>Don’t change price</option></select>
<input name="price" inputmode="decimal" size="7" placeholder="0.00" value="${esc(o.price || '')}" aria-label="Fixed price">
<label class="check"><input type="checkbox" name="belowMinimumOk" value="yes" ${o.belowMinimumOk ? 'checked' : ''}> allow below minimum margin</label>
<button class="secondary">Save</button>`, 'inline');
}

export function productsPage({ plan, settings, csrf, flash }) {
  const excluded = new Set(settings.excludedSkus);
  const priceOf = new Map();
  for (const c of plan?.prices?.changes || []) priceOf.set(c.sku, `Price ${arrow(c.price)}, cost ${arrow(c.cost)}`);
  for (const u of plan?.prices?.unchanged || []) priceOf.set(u.sku, `Price ${money(u.price.to)}, cost ${money(u.cost.to)}${u.marginPct === null ? '' : `, margin ${u.marginPct}%`}`);
  for (const h of plan?.prices?.held || []) priceOf.set(h.sku, 'Price held: ' + esc(h.reasons.map(explain).join('; ')));
  const items = [];
  if (plan) {
    for (const c of plan.changes) items.push({ sku: c.sku, title: c.variant.title, status: `Would change ${c.from} → ${c.to}` });
    for (const u of plan.unchanged) items.push({ sku: u.sku, title: u.variant.title, status: `Correct (${u.quantity})` });
    for (const h of plan.held) items.push({ sku: h.sku, title: h.variant?.title, status: 'Held: ' + h.reasons.map(explain).join('; ') });
    for (const p of plan.problems) if (p.sku || p.variant) items.push({ sku: p.sku || '', title: p.variant?.title || '', status: 'Check: ' + explain(p.type) });
  }
  for (const sku of settings.excludedSkus) if (!items.some((i) => i.sku === sku)) items.push({ sku, title: '', status: 'Switched off' });
  items.sort((a, b) => a.sku.localeCompare(b.sku));
  return layout({ title: 'Products', csrf, flash, body: `
<p>Products are chosen in Shopify: give a product the tag <code>${esc(settings.selectionTag)}</code> and set its SKU to the Novexco code.
Here you can switch a tagged product off without removing its tag. This list comes from the latest preview${plan ? ` (${when(plan.createdAt)})` : ''}.</p>
<table><tr><th>SKU</th><th>Product</th><th>Status</th>${settings.pricing.mode === 'cost-and-price' ? '<th>Selling price</th>' : ''}<th>Sync</th></tr>
${items.length ? items.map((i) => `<tr><td>${esc(i.sku)}</td><td>${esc(i.title)}</td><td>${esc(i.status)}${priceOf.has(i.sku) ? `<br><small>${priceOf.get(i.sku)}</small>` : ''}</td>${settings.pricing.mode === 'cost-and-price' ? `<td>${i.sku ? overrideForm(i.sku, settings, csrf) : ''}</td>` : ''}<td>${i.sku ? form(excluded.has(i.sku) ? '/products/include' : '/products/exclude', csrf, `<input type="hidden" name="sku" value="${esc(i.sku)}"><button class="${excluded.has(i.sku) ? '' : 'secondary'}">${excluded.has(i.sku) ? 'Switch on' : 'Switch off'}</button>`, 'inline') : ''}</td></tr>`).join('') : '<tr><td colspan="5">No preview yet. Click “Check Novexco now” on the Overview page.</td></tr>'}
</table>` });
}

export function settingsPage({ settings, state, csrf, flash }) {
  const s = settings;
  const wh = WAREHOUSES.map((w) => `<label class="check"><input type="checkbox" name="warehouses" value="${w.code}" ${s.stock.warehouses.includes(w.code) ? 'checked' : ''}> ${esc(w.name)} (${w.code})</label>`).join('');
  return layout({ title: 'Settings', csrf, flash, body: form('/settings', csrf, `
<fieldset><legend>Safety</legend>
<label class="check"><input type="checkbox" name="dryRun" value="yes" ${s.dryRun ? 'checked' : ''}> Dry run — preview only, never write to Shopify</label>
<label class="check"><input type="checkbox" name="paused" value="yes" ${s.paused ? 'checked' : ''}> Pause all scheduled syncing</label>
</fieldset>
<fieldset><legend>Which Novexco warehouses count toward your stock</legend>
<p>Each one is counted once. Calgary is the only one inside your 2-business-day delivery promise.</p>${wh}
<label>Safety buffer <input type="number" name="buffer" min="0" max="1000" value="${s.stock.buffer}"></label>
<small>Subtracted from Novexco’s number. Example: buffer 2 and Novexco has 3 → Shopify shows 1.</small>
<label class="check"><input type="checkbox" name="emptyMeansZero" value="yes" ${s.stock.emptyMeansZero ? 'checked' : ''}> Treat a blank Novexco quantity as 0 <small>(leave off until Novexco confirms in writing)</small></label>
<label class="check"><input type="checkbox" name="syncDropShip" value="yes" ${s.stock.syncDropShip ? 'checked' : ''}> Also update drop-ship items</label>
</fieldset>
<fieldset><legend>Schedule</legend>
<label>Check Novexco <select name="scheduleMode">
<option value="off" ${s.schedule.mode === 'off' ? 'selected' : ''}>Only when I click the button</option>
<option value="interval" ${s.schedule.mode === 'interval' ? 'selected' : ''}>On a schedule</option></select></label>
<label>Every <select name="everyHours">${ALLOWED_INTERVALS.map((h) => `<option value="${h}" ${s.schedule.everyHours === h ? 'selected' : ''}>${h} hour${h > 1 ? 's' : ''}</option>`).join('')}</select></label>
<small>Scheduled checks make a preview. They only write to Shopify if automatic updates (below) are on.</small>
</fieldset>
<fieldset><legend>Automatic updates</legend>
<p>When on, scheduled checks write stock (and, once you have approved one price update by hand, price/cost) changes without waiting for you — except when a run looks unusual
(more than 200 changes, more than a quarter of products dropping to zero, or a price changing more than your limit); those wait for your review.
Can only be turned on after dry run is off and at least one manual update has succeeded${state.manualApplySucceeded ? ' (done)' : ' (not yet)'}.</p>
<label class="check"><input type="checkbox" name="autoApply" value="yes" ${s.autoApply.enabled ? 'checked' : ''}> Write scheduled changes automatically</label>
<label>Your name (required to turn this on) <input name="autoApplyBy" maxlength="60" value="${esc(s.autoApply.approvedBy || '')}"></label>
</fieldset>
<fieldset><legend>Shopify</legend>
<label>Product tag <input name="selectionTag" value="${esc(s.selectionTag)}" maxlength="60" required></label>
<label>Location name <input name="locationName" value="${esc(s.locationName)}" maxlength="100" required></label>
</fieldset>
${supplierFieldsFieldset(s)}
${pricingFieldset(s.pricing)}
<button>Save settings</button>`) });
}

function pricingFieldset(p) {
  const opt = (v, label, cur) => `<option value="${v}" ${cur === v ? 'selected' : ''}>${label}</option>`;
  const roundLabel = { cents: 'To the cent (e.g. 12.37)', 'end-99': 'Up to .99 (e.g. 12.99)', 'end-95': 'Up to .95 (e.g. 12.95)', whole: 'Up to a whole dollar (e.g. 13.00)' };
  return `<fieldset><legend>Pricing</legend>
<p>Novexco’s price to you is your <strong>cost</strong>. It goes into Shopify’s “Cost per item”, which customers never see.
Your <strong>selling price</strong> is worked out from cost using your rule below. Every change still shows in the preview first.</p>
<label>What the connector updates <select name="pricingMode">
${opt('off', 'Nothing — leave prices and costs alone', p.mode)}
${opt('cost', 'Cost per item only', p.mode)}
${opt('cost-and-price', 'Cost per item and selling price', p.mode)}</select></label>
<label>Rule <select name="pricingMethod">${opt('markup', 'Markup: % added on top of cost', p.method)}${opt('margin', 'Margin: % of the selling price that is profit', p.method)}</select></label>
<label>Percent <input type="number" name="pricingPercent" min="1" max="500" step="0.1" value="${esc(p.percent ?? '')}" placeholder="not set"></label>
<small>Example on a $10.00 cost: 40% markup → $14.00; 40% margin → $16.67. Prices are only changed once this is set.</small>
<label>Rounding <select name="pricingRounding">${ROUNDING.map((r) => opt(r, roundLabel[r], p.rounding)).join('')}</select></label>
<small>Always rounds up, so rounding never lowers your margin.</small>
<label>Minimum margin % <input type="number" name="minMarginPercent" min="0" max="90" step="0.1" value="${esc(p.minMarginPercent)}"></label>
<small>A price that would make less than this is held for you to look at, never written.</small>
<label>Flag price changes bigger than % <input type="number" name="maxChangePercent" min="1" max="500" value="${esc(p.maxChangePercent)}"></label>
<small>Bigger changes are marked in the preview and are never applied automatically.</small>
<label>Add Novexco’s eco-fee for <select name="feeRegion">${opt('', 'No province (don’t add fees to cost)', p.feeRegion)}${FEE_REGIONS.map((r) => opt(r, r, p.feeRegion)).join('')}</select></label>
<small>Novexco charges some products an environmental fee that depends on the province they ship to. Alberta (AB) is where your orders ship.</small>
<label class="check"><input type="checkbox" name="usePromoPrice" value="yes" ${p.usePromoPrice ? 'checked' : ''}> Use Novexco promo prices as my cost while a promotion runs</label>
<small>Leave off to keep prices steady; promotions end and your prices would then go back up. A contract price, when Novexco sends one, is always used.</small>
<h3>Different rules for some products</h3>
<p><small>Products with one of these Shopify tags use the rule on that line instead of the main rule above.
“Don’t change price” still updates Cost per item. Per-product fixed prices (Products page) beat everything here.
Leave the minimum blank to use the main minimum. “New products” sets the starting price for products added through Add products (for example, a starting markup while existing prices are left alone). To remove a line, clear its tag.</small></p>
<table><tr><th>Shopify tag</th><th>Rule</th><th>%</th><th>Minimum margin %</th><th>New products</th><th>%</th></tr>
${Array.from({ length: MAX_GROUPS }, (_, i) => {
    const g = (p.groups || [])[i] || {};
    return `<tr><td><input name="groupTag${i}" maxlength="60" value="${esc(g.tag || '')}" aria-label="Tag ${i + 1}"></td>
<td><select name="groupRule${i}" aria-label="Rule ${i + 1}">${opt('keep', 'Don’t change price', g.rule || 'keep')}${opt('margin', 'Margin %', g.rule)}${opt('markup', 'Markup %', g.rule)}</select></td>
<td><input type="number" name="groupPercent${i}" min="0" max="500" step="0.1" value="${esc(g.percent ?? '')}" aria-label="Percent ${i + 1}"></td>
<td><input type="number" name="groupMin${i}" min="0" max="90" step="0.1" value="${esc(g.minMarginPercent ?? '')}" aria-label="Minimum ${i + 1}"></td>
<td><select name="groupNewRule${i}" aria-label="New products rule ${i + 1}">${opt('same', 'Same rule', g.newRule || 'same')}${opt('margin', 'Margin %', g.newRule)}${opt('markup', 'Markup %', g.newRule)}</select></td>
<td><input type="number" name="groupNewPercent${i}" min="0" max="500" step="0.1" value="${esc(g.newPercent ?? '')}" aria-label="New products percent ${i + 1}"></td></tr>`;
  }).join('')}</table>
<p><small>Per-product fixed prices: Products page.</small></p>
</fieldset>`;
}

export function logPage({ entries, csrf, flash }) {
  const describe = (e) => {
    switch (e.type) {
      case 'stock-set': return `Stock for ${e.sku}: ${e.old} → ${e.new}`;
      case 'preview': return `Preview (${e.trigger}): ${e.changes} stock to change, ${e.held} held, ${e.problems} to check${e.priceChanges ? `; ${e.priceChanges} price/cost to change` : ''}${e.priceError ? '; prices could not be checked' : ''}`;
      case 'apply-start': return `Writing ${e.changes} change(s), approved by ${e.approvedBy}`;
      case 'apply-end': return `Finished: ${e.applied} written, ${e.failed} failed`;
      case 'apply-rejected': return `Shopify rejected ${e.skus.join(', ')}: ${e.userErrors.map((u) => u.message).join('; ')}`;
      case 'apply-error': return `Error writing ${e.skus.join(', ')}: ${e.error}`;
      case 'auto-apply-skipped': return `Not applied automatically: ${e.reasons.join('; ')}`;
      case 'settings': return `Settings changed: ${e.changed.join(', ')}`;
      case 'error': return `Error during ${e.during}: ${e.message}`;
      case 'import-preview': return `Import preview (${e.fileName}): ${e.create} new, ${e.update} updates, ${e.errors} rows with errors`;
      case 'import-start': return `Import approved by ${e.approvedBy}: ${e.create} new, ${e.update} updates`;
      case 'product-created': return `Created draft ${e.sku} “${e.title}” at $${e.price}`;
      case 'product-updated': return `Updated ${e.sku} ${e.field}`;
      case 'import-rejected': return `Shopify rejected ${e.sku}: ${(e.userErrors || []).map((u) => u.message).join('; ')}`;
      case 'import-error': return `Import error for ${e.sku}: ${e.error}`;
      case 'import-end': return `Import finished: ${e.created} created, ${e.updated} updated, ${e.skipped} skipped, ${e.failed} failed`;
      case 'price-set': return `Price for ${e.sku}: ${e.old.price} → ${e.new.price}; cost ${e.old.cost ?? 'none'} → ${e.new.cost}`;
      case 'price-apply-start': return `Writing ${e.changes} price/cost change(s), approved by ${e.approvedBy}`;
      case 'price-apply-end': return `Prices finished: ${e.applied} written, ${e.failed} failed`;
      case 'price-apply-rejected': return `Shopify rejected prices for ${e.skus.join(', ')}: ${e.error}`;
      case 'price-apply-error': return `Error writing prices: ${e.error}`;
      case 'price-skipped-changed': return `Price for ${e.sku} not changed: it was changed in Shopify after the preview`;
      case 'login': return `Login ${e.ok ? 'succeeded' : 'failed'}`;
      default: return e.type;
    }
  };
  return layout({ title: 'Change log', csrf, flash, body: `<p>Newest first. Every stock, price and cost change shows the old and new value. The full log is kept on the server.</p>
<table><tr><th>When</th><th>What</th><th>Preview</th></tr>
${entries.length ? entries.map((e) => `<tr class="${/error|rejected/.test(e.type) ? 'bad' : ''}"><td>${when(e.at)}</td><td>${esc(describe(e))}</td><td>${e.runId ? `<a href="/${String(e.runId).startsWith('imp-') ? 'import' : 'preview'}/${esc(e.runId)}">view</a>` : ''}</td></tr>`).join('') : '<tr><td colspan="3">Nothing yet.</td></tr>'}</table>` });
}

export const CSS = `
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1f2933;background:#f5f7fa}
header{display:flex;flex-wrap:wrap;gap:1rem;align-items:center;justify-content:space-between;padding:.75rem 1.5rem;background:#1f3a5f;color:#fff}
header nav{display:flex;gap:1rem;align-items:center;flex-wrap:wrap}header a,header .link{color:#fff;text-decoration:none;background:none;border:0;padding:0;font:inherit;cursor:pointer}
main{max-width:1000px;margin:0 auto;padding:1.5rem}h1{margin-top:0}h2{font-size:1.05rem}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:1rem}
.card{background:#fff;border:1px solid #d9e2ec;border-radius:8px;padding:1rem;margin-bottom:1rem}.card h2{margin:0 0 .4rem;font-size:.85rem;color:#52606d;text-transform:uppercase}
.card.bad{border-color:#e12d39}.actions{display:flex;gap:1rem;flex-wrap:wrap;margin:1rem 0}
button{background:#1f3a5f;color:#fff;border:0;border-radius:6px;padding:.55rem 1rem;font:inherit;cursor:pointer}button.secondary{background:#fff;color:#1f3a5f;border:1px solid #1f3a5f}
table{width:100%;border-collapse:collapse;background:#fff;margin-bottom:1.5rem}th,td{text-align:left;padding:.45rem .6rem;border-bottom:1px solid #e4e7eb;vertical-align:top}th{background:#f0f4f8;font-size:.85rem}
tr.bad td{background:#fff5f5}td:first-child{white-space:nowrap}.pill{display:inline-block;padding:.15rem .6rem;border-radius:999px;font-weight:600}.pill.ok{background:#e3f9e5;color:#05400a}.pill.warn{background:#fff3c4;color:#5c4813}
.flash{padding:.6rem .9rem;border-radius:6px;background:#e3f9e5}.flash.bad{background:#ffe3e3}.flash.warn{background:#fff3c4}
fieldset{background:#fff;border:1px solid #d9e2ec;border-radius:8px;margin:0 0 1rem;padding:1rem}legend{font-weight:600;padding:0 .3rem}
label{display:block;margin:.5rem 0}label.check{display:flex;gap:.5rem;align-items:flex-start}input,select{font:inherit;padding:.35rem;border:1px solid #9aa5b1;border-radius:4px}
small{color:#52606d}form.inline{display:inline}pre{white-space:pre-wrap;font-size:.8rem}code{background:#e4e7eb;padding:0 .3rem;border-radius:3px}`;

// ---------- product import ----------

export function importPage({ csrf, flash, recent, settings }) {
  return layout({ title: 'Add products', csrf, flash, body: `
<p>Add Novexco products to Shopify from a spreadsheet. Every new product is created as a <strong>draft</strong>
with the SKU, stock tracking, the <code>${esc(settings.selectionTag)}</code> tag and the “${esc(settings.locationName)}” location already set.
Nothing is published, and nothing is deleted.</p>
<ol>
<li><a href="/import/template.csv">Download the template</a> and open it in Excel or Google Sheets.</li>
<li>Fill in one row per product (delete the example row). Save as <strong>CSV</strong>.</li>
<li>Upload it below. You'll see a preview first; nothing is written until you approve it.</li>
</ol>
<form method="post" action="/import" enctype="multipart/form-data" class="card">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<label>Spreadsheet (CSV, up to ${MAX_ROWS} rows) <input type="file" name="file" accept=".csv,text/csv" required></label>
<button>Upload and preview</button></form>
<h2>Columns</h2>
<table><tr><th>Column</th><th>Needed?</th><th>What to put</th></tr>
${COLUMNS.map((c) => `<tr><td><code>${c.key}</code></td><td>${c.required ? 'Required' : 'Optional'}</td><td>${esc(c.help)}</td></tr>`).join('')}</table>
<h2>Products already in Shopify</h2>
<p>If a code is already in Shopify, the import only changes the fields you've marked as supplier-controlled in
<a href="/settings">Settings</a> (now: ${settings.supplierFields.length ? esc(settings.supplierFields.join(', ')) : '<strong>none</strong> — existing products are left alone'}).
It never changes prices of existing products.</p>
${recent.length ? `<h2>Recent imports</h2><ul>${recent.map((r) => `<li><a href="/import/${esc(r.id)}">${when(r.createdAt)}</a> — ${esc(r.fileName)}${r.appliedAt ? ' (applied)' : ''}</li>`).join('')}</ul>` : ''}` });
}

const fmtVal = (v) => (v === null || v === undefined || v === '' ? '(empty)' : Array.isArray(v) ? `${v.length} image(s)` : typeof v === 'object' ? `${v.value} ${String(v.unit).toLowerCase()}` : String(v).replace(/<[^>]+>/g, ' ').slice(0, 120));

export function importPreviewPage({ plan, settings, csrf, flash }) {
  const r = plan.applyResult;
  const n = plan.create.length + plan.update.length;
  const approve = plan.appliedAt || n === 0 ? '' : settings.dryRun
    ? '<p class="flash warn">Dry run is on, so this import cannot be applied. Turn dry run off in Settings when you are ready.</p>'
    : form(`/import/${esc(plan.id)}/apply`, csrf, `<h2>Approve</h2>
<label>Your name <input name="approvedBy" required maxlength="60"></label>
<label class="check"><input type="checkbox" name="confirm" value="yes" required> I have checked this preview. Create ${plan.create.length} draft product(s) and update ${plan.update.length}.</label>
<button>Approve and write to Shopify</button>`, 'card');
  return layout({ title: `Import preview: ${plan.fileName}`, csrf, flash, body: `
<p>${plan.create.length} new draft product(s), ${plan.update.length} update(s), ${plan.skipped.length} skipped, ${plan.errors.length} row(s) with errors.</p>
${plan.novexcoError ? `<p class="flash warn">Novexco could not be checked (${esc(plan.novexcoError)}). New products will start at 0 stock as drafts until the stock sync runs.</p>` : ''}
${plan.unknownColumns?.length ? `<p class="flash warn">Ignored columns: ${esc(plan.unknownColumns.join(', '))}</p>` : ''}
${r ? `<p class="flash ${r.failed.length ? 'warn' : 'ok'}">Applied ${when(plan.appliedAt)} by ${esc(plan.approvedBy)}: ${r.created.length} created, ${r.updated.length} updated, ${r.skipped.length} skipped, ${r.failed.length} failed.</p>
${r.failed.length ? `<table><tr><th>Code</th><th>Failed because</th></tr>${r.failed.map((f) => `<tr class="bad"><td>${esc(f.code)}</td><td>${esc(f.error)}</td></tr>`).join('')}</table>` : ''}
${r.skipped.length ? `<table><tr><th>Code</th><th>Skipped when applying</th></tr>${r.skipped.map((f) => `<tr><td>${esc(f.code)}</td><td>${esc(f.reason)}</td></tr>`).join('')}</table>` : ''}` : ''}
${plan.errors.length ? `<h2>Rows to fix (${plan.errors.length})</h2><table><tr><th>Row</th><th>Code</th><th>Problem</th></tr>
${plan.errors.map((e) => `<tr class="bad"><td>${e.line}</td><td>${esc(e.code)}</td><td>${e.errors.map(esc).join('<br>')}</td></tr>`).join('')}</table>` : ''}
<h2>New draft products (${plan.create.length})</h2>
<table><tr><th>Code (SKU)</th><th>Title</th><th>Price</th><th>Cost</th><th>Images</th><th>Starting stock</th><th>Notes</th></tr>
${plan.create.length ? plan.create.map((c) => `<tr><td>${esc(c.code)}</td><td>${esc(c.data.title)}</td><td>$${esc(c.data.price)}${c.priceNote ? `<br><small>${esc(c.priceNote)}</small>` : ''}</td><td>${c.data.cost ? '$' + esc(c.data.cost) : '—'}</td><td>${c.data.images.length}</td><td>${c.initialQuantity}<br><small>${esc(c.stockNote)}${c.stockFlags ? ' ' + c.stockFlags.map(explain).map(esc).join('; ') : ''}</small></td><td><small>${c.warnings.map(esc).join('<br>')}</small></td></tr>`).join('') : '<tr><td colspan="7">None</td></tr>'}</table>
${approve}
<h2>Updates to existing products (${plan.update.length})</h2>
<table><tr><th>Code</th><th>Product</th><th>Field</th><th>Shopify now → from file</th></tr>
${plan.update.length ? plan.update.flatMap((u) => u.diffs.map((d) => `<tr><td>${esc(u.code)}</td><td>${esc(u.title)}</td><td>${esc(d.field)}</td><td>${esc(fmtVal(d.old))} → <strong>${esc(fmtVal(d.new))}</strong></td></tr>`)).join('') : '<tr><td colspan="4">None</td></tr>'}</table>
<h2>Skipped (${plan.skipped.length})</h2>
<table><tr><th>Row</th><th>Code</th><th>Product</th><th>Why</th></tr>
${plan.skipped.length ? plan.skipped.map((s) => `<tr><td>${s.line}</td><td>${esc(s.code)}</td><td>${esc(s.title)}</td><td>${esc(s.reason)}</td></tr>`).join('') : '<tr><td colspan="4">None</td></tr>'}</table>` });
}

export function supplierFieldsFieldset(settings) {
  return `<fieldset><legend>Supplier-controlled fields (product import)</legend>
<p>When an imported code is already in Shopify, only the ticked fields are updated from the file — and only if
you haven't edited them since the preview. Leave all unticked to protect your own wording and photos. Prices of existing products are never changed.</p>
${SUPPLIER_FIELDS.map((f) => `<label class="check"><input type="checkbox" name="supplierFields" value="${f.key}" ${settings.supplierFields.includes(f.key) ? 'checked' : ''}> ${esc(f.label)}</label>`).join('')}
</fieldset>`;
}
