// Novexco "Price Request / GetPrice" API (SAP RFC Z_SD_PRICE).
// Structure from Novexco's API Reference + sample request/response, and checked against
// the live QA system on 2026-12-09. Endpoint: {NOVEXCO_BASE_URL}/GetPrice, text/xml.
//
// What the QA system actually returned (differs from the docs in places):
//   - Request with 000000000000000133 and 133 -> one item, MATERIAL "133" (short form).
//   - FEES/item: FEE "ZECO-Eco-fees", REGION "AB-Alberta" (English names, unlike the docs'
//     "ZECO-Ecofrais"/"QC-Québec"), AMOUNT left-padded with spaces ("               0.70").
//   - SCALE_UOM "PAK" (not in the documented list), plus EA and BTE.
//   - RETURN_ERROR "This product has not yet been priced..." (not in the documented list).
//   - Every item had SCALE_LEVEL 1.0, PROMO_PRICE 0.0, CONTRACT_PRICE 0.0; no tiers seen yet.
//
// SECURITY: the request XML contains the account password. Never log it.
// Nothing missing or blank is ever turned into 0: numbers are null unless the text is clean.

import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { escapeXml } from './request.js';
import { NovexcoResponseError } from './response.js';

const SOAP_NS = 'http://schemas.xmlsoap.org/soap/envelope/';
const RFC_NS = 'urn:sap-com:document:sap:rfc:functions';
const MAX_LEN = { CUSTOMER: 10, PASSWORD: 40, LANGUAGE: 2, SOLDTO: 10 };

const el = (name, v) => (v === undefined || v === null || v === '' ? `<${name}/>` : `<${name}>${escapeXml(v)}</${name}>`);

/** Element order follows Novexco's sample: CUSTOMER, PASSWORD, LANGUAGE, SOLDTO, MATERIALS. */
export function buildPriceRequest({ customer, password, language, soldTo, materials }) {
  if (!customer) throw new Error('CUSTOMER is required');
  if (!password) throw new Error('PASSWORD is required');
  for (const [k, v] of Object.entries({ CUSTOMER: customer, PASSWORD: password, LANGUAGE: language, SOLDTO: soldTo })) {
    if (v && String(v).length > MAX_LEN[k]) throw new Error(`${k} is longer than the documented maximum of ${MAX_LEN[k]} characters`);
  }
  if (!Array.isArray(materials) || materials.length === 0) throw new Error('At least one material number is required');
  for (const m of materials) if (typeof m !== 'string' || !m.trim()) throw new Error('Material numbers must be non-empty text');
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soap:Envelope xmlns:soap="${SOAP_NS}" xmlns:urn="${RFC_NS}">` +
    `<soap:Body><urn:Z_SD_PRICE>` +
    el('CUSTOMER', customer) + el('PASSWORD', password) + el('LANGUAGE', language) + el('SOLDTO', soldTo) +
    `<MATERIALS>${materials.map((m) => `<item>${el('MATERIAL_NUMBER', m)}</item>`).join('')}</MATERIALS>` +
    `</urn:Z_SD_PRICE></soap:Body></soap:Envelope>`
  );
}

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: true,
  parseTagValue: false,
  trimValues: true,
  isArray: (name, jpath) => /(RETURN_LIST|RETURN_ERROR|FEES)\.item$/.test(jpath),
});

function text(v) {
  if (v === undefined) return undefined;
  if (v === null || typeof v === 'object') return '';
  return String(v).trim();
}

/** A clean decimal (optionally negative), else null. "0.0" -> 0. Never defaults to 0. */
export function priceOrNull(raw) {
  const s = text(raw);
  if (s === undefined || s === '' || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}

const list = (v) => (v === undefined || v === null || v === '' ? [] : Array.isArray(v) ? v : [v]);

export function parsePriceResponse(xml) {
  if (typeof xml !== 'string' || xml.trim() === '') throw new NovexcoResponseError('Empty response from Novexco');
  const valid = XMLValidator.validate(xml);
  if (valid !== true) throw new NovexcoResponseError('Novexco response is not valid XML', { reason: valid.err?.msg });
  const body = parser.parse(xml)?.Envelope?.Body;
  if (!body) throw new NovexcoResponseError('Response has no SOAP Body');
  if (body.Fault !== undefined) {
    const f = body.Fault || {};
    throw new NovexcoResponseError('Novexco returned a fault', { faultcode: text(f.faultcode), faultstring: text(f.faultstring) });
  }
  const r = body.Z_SD_PRICEResponse;
  if (r === undefined) throw new NovexcoResponseError('Response is missing Z_SD_PRICEResponse');

  const message = text(r.MESSAGE);
  const rows = list(r.RETURN_LIST?.item).map((it) => ({
    material: text(it.MATERIAL) ?? '',
    scaleLevelRaw: text(it.SCALE_LEVEL) ?? null,
    scaleLevel: priceOrNull(it.SCALE_LEVEL),
    netPriceRaw: text(it.NET_PRICE) ?? null,
    netPrice: priceOrNull(it.NET_PRICE),
    currency: text(it.CURRENCY_KEY) ?? null,
    unit: text(it.SCALE_UOM) ?? null,
    promoPriceRaw: text(it.PROMO_PRICE) ?? null,
    promoPrice: priceOrNull(it.PROMO_PRICE),
    contractPriceRaw: text(it.CONTRACT_PRICE) ?? null,
    contractPrice: priceOrNull(it.CONTRACT_PRICE),
    fees: list(it.FEES?.item).map((f) => ({
      fee: text(f.FEE) ?? '',
      region: text(f.REGION) ?? '',
      regionCode: (text(f.REGION) ?? '').split('-')[0].trim().toUpperCase(),
      amountRaw: text(f.AMOUNT) ?? null,
      amount: priceOrNull(f.AMOUNT),
      unit: text(f.UOM) ?? null,
    })),
    error: text(it.ERROR) || null,
  }));
  const errors = list(r.RETURN_ERROR?.item).map((it) => ({ material: text(it.MATERIAL) ?? '', error: text(it.ERROR) || 'unknown error' }));
  return { message: message ?? null, hasWarning: Boolean(message), rows, errors };
}
