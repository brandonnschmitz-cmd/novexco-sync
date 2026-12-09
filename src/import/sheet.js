// Product spreadsheet: template, reading and checking.
// The owner fills this in (or it is produced from the e-content feed later).
// Nothing here talks to Shopify or Novexco.

import { parse } from 'csv-parse/sync';

export const COLUMNS = [
  { key: 'novexco_code', label: 'Novexco code', required: true, help: 'Becomes the SKU. Must match the code Novexco uses.' },
  { key: 'title', label: 'Title', required: true, help: 'Product name customers see.' },
  { key: 'price', label: 'Price', help: 'Leave blank to price it from Novexco’s cost with your pricing rule (Settings → Pricing). Or type your own, e.g. 24.99. Never 0.' },
  { key: 'cost', label: 'Cost', help: 'Your Novexco cost, e.g. 12.40. Stored as Shopify “Cost per item”.' },
  { key: 'description', label: 'Description', help: 'Plain text. Blank lines start new paragraphs.' },
  { key: 'barcode', label: 'Barcode', help: 'UPC/EAN, digits only.' },
  { key: 'weight', label: 'Weight', help: 'Number, e.g. 2.5' },
  { key: 'weight_unit', label: 'Weight unit', help: 'kg, g, lb or oz (default kg).' },
  { key: 'vendor', label: 'Vendor / brand', help: 'e.g. Hilroy' },
  { key: 'product_type', label: 'Product type', help: 'e.g. Paper' },
  { key: 'tags', label: 'Tags', help: 'Extra tags, separated by commas.' },
  { key: 'image_urls', label: 'Image URLs', help: 'One or more https:// links, separated by |' },
];

export const MAX_ROWS = 500;
const UNITS = { kg: 'KILOGRAMS', g: 'GRAMS', lb: 'POUNDS', lbs: 'POUNDS', oz: 'OUNCES' };

export function templateCsv() {
  const header = COLUMNS.map((c) => c.key).join(',');
  const example = ['EXAMPLE-123', 'Example copy paper 8.5x11 (delete this row)', '', '',
    'Bright white multipurpose paper.\n\n5000 sheets per case.', '061234567890', '22.5', 'kg', 'ExampleBrand', 'Paper', 'paper,copy', 'https://example.com/image.jpg']
    .map((v) => `"${v.replace(/"/g, '""')}"`).join(',');
  return '﻿' + header + '\n' + example + '\n';
}

function money(raw) {
  const s = String(raw ?? '').trim().replace(/^\$/, '').replace(/,/g, '');
  if (s === '') return { value: null };
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return { error: `“${raw}” is not a money amount` };
  return { value: s.includes('.') ? s.replace(/(\.\d)$/, '$10') : `${s}.00` };
}

export function textToHtml(text) {
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return String(text).split(/\r?\n\s*\r?\n/).map((p) => p.trim()).filter(Boolean)
    .map((p) => `<p>${esc(p).replace(/\r?\n/g, '<br>')}</p>`).join('');
}

/** Parse CSV text into checked rows. Returns { rows, fileErrors }. */
export function readSheet(text) {
  let records;
  try {
    records = parse(String(text).replace(/^﻿/, ''), { columns: (h) => h.map((x) => x.trim().toLowerCase()), skip_empty_lines: true, trim: true, relax_column_count: true });
  } catch (e) {
    return { rows: [], fileErrors: [`The file could not be read as CSV: ${e.message}`] };
  }
  const fileErrors = [];
  if (records.length === 0) fileErrors.push('The file has no product rows.');
  if (records.length > MAX_ROWS) fileErrors.push(`The file has ${records.length} rows; the limit per import is ${MAX_ROWS}. Split it into smaller files.`);
  const known = new Set(COLUMNS.map((c) => c.key));
  const headers = records.length ? Object.keys(records[0]) : [];
  for (const c of COLUMNS.filter((c) => c.required)) if (records.length && !headers.includes(c.key)) fileErrors.push(`Missing column “${c.key}”. Download the template to see the column names.`);
  const unknown = headers.filter((h) => !known.has(h));
  if (fileErrors.length) return { rows: [], fileErrors };

  const rows = records.map((r, i) => checkRow(r, i + 2));
  return { rows, fileErrors, unknownColumns: unknown };
}

function checkRow(r, line) {
  const errors = [];
  const warnings = [];
  const code = String(r.novexco_code ?? '').trim();
  if (!code) errors.push('Novexco code is empty');
  else if (code.length > 40 || /\s/.test(code)) errors.push('Novexco code has spaces or is too long');
  if (/^EXAMPLE-/i.test(code)) errors.push('This is the example row from the template');
  const title = String(r.title ?? '').trim();
  if (!title) errors.push('Title is empty');
  if (title.length > 255) errors.push('Title is longer than 255 characters');

  const price = money(r.price);
  if (price.error) errors.push(`Price: ${price.error}`);
  else if (price.value && Number(price.value) <= 0) errors.push('Price is 0 (a price is never set to 0; leave it blank to use your pricing rule)');
  const cost = money(r.cost);
  if (cost.error) errors.push(`Cost: ${cost.error}`);
  if (price.value && cost.value && Number(price.value) <= Number(cost.value)) warnings.push('Price is at or below cost');

  const barcode = String(r.barcode ?? '').trim();
  if (barcode && !/^\d{8,14}$/.test(barcode)) errors.push('Barcode must be 8–14 digits');

  let weight = null;
  const wRaw = String(r.weight ?? '').trim();
  if (wRaw) {
    const unit = UNITS[String(r.weight_unit || 'kg').trim().toLowerCase()];
    if (!/^\d+(\.\d+)?$/.test(wRaw)) errors.push('Weight must be a number');
    else if (!unit) errors.push('Weight unit must be kg, g, lb or oz');
    else weight = { value: Number(wRaw), unit };
  }

  const images = String(r.image_urls ?? '').split('|').map((u) => u.trim()).filter(Boolean);
  for (const u of images) {
    let ok = false;
    try { ok = new URL(u).protocol === 'https:'; } catch { /* not a URL */ }
    if (!ok) errors.push(`Image link is not an https:// address: ${u.slice(0, 80)}`);
  }
  if (images.length > 10) errors.push('More than 10 images');
  if (images.length === 0) warnings.push('No images');
  const description = String(r.description ?? '').trim();
  if (!description) warnings.push('No description');

  const tags = String(r.tags ?? '').split(',').map((t) => t.trim()).filter(Boolean).slice(0, 50);

  return {
    line, code, errors, warnings,
    data: {
      title, price: price.value, cost: cost.value || null, barcode: barcode || null, weight,
      descriptionHtml: description ? textToHtml(description) : null,
      vendor: String(r.vendor ?? '').trim() || null,
      productType: String(r.product_type ?? '').trim() || null,
      tags, images,
    },
  };
}
