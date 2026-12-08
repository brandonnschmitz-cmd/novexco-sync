// Parses Novexco's inventory response.
// Structure from Novexco's sample response + field docs:
//   Envelope > Body > Z_SD_INVENTORY_RFCResponse > [MESSAGE] [TOTAL] RESPONSE > item*
//     item: PRODUCT_CODE, PRODUCT_STATUS, PRODUCT_STATUS_PLANT, DROP, WEIGHT,
//           PRODUCT_MANAGER, WAREHOUSE > item* (CODE, NAME, QUANTITY, RECEIVINGDATE)
//
// Rules:
// - Namespace prefixes are ignored (Novexco's request uses "soap:", its response "soap-env:").
// - Nothing missing or blank is ever turned into 0. Raw text is kept, and the numeric
//   value is null unless the text is a clean number. Stock decisions happen in stock/rules.js.
// - A SOAP Fault, a missing response element, or unreadable XML throws NovexcoResponseError.

import { XMLParser, XMLValidator } from 'fast-xml-parser';

export class NovexcoResponseError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'NovexcoResponseError';
    this.details = details;
  }
}

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: true,
  parseTagValue: false, // keep everything as text; we convert numbers ourselves
  trimValues: true,
  isArray: (name, jpath) => jpath.endsWith('RESPONSE.item') || jpath.endsWith('WAREHOUSE.item'),
});

/** Text of an element; '' for <X/> or <X></X>; undefined if the element is absent. */
function text(v) {
  if (v === undefined || v === null) return v === null ? '' : undefined;
  if (typeof v === 'object') return ''; // empty element parsed as {}
  return String(v).trim();
}

/** A clean non-negative decimal number, else null. Never defaults to 0. */
export function toNumberOrNull(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}

function asList(v) {
  if (v === undefined || v === null || v === '') return [];
  return Array.isArray(v) ? v : [v];
}

export function parseInventoryResponse(xml) {
  if (typeof xml !== 'string' || xml.trim() === '') {
    throw new NovexcoResponseError('Empty response from Novexco');
  }
  const valid = XMLValidator.validate(xml);
  if (valid !== true) {
    throw new NovexcoResponseError('Novexco response is not valid XML', { reason: valid.err?.msg });
  }
  const doc = parser.parse(xml);
  const body = doc?.Envelope?.Body;
  if (!body) throw new NovexcoResponseError('Response has no SOAP Body');

  if (body.Fault !== undefined) {
    const f = body.Fault || {};
    throw new NovexcoResponseError('Novexco returned a fault', {
      faultcode: text(f.faultcode),
      faultstring: text(f.faultstring),
    });
  }

  const r = body.Z_SD_INVENTORY_RFCResponse;
  if (r === undefined) throw new NovexcoResponseError('Response is missing Z_SD_INVENTORY_RFCResponse');

  const message = text(r.MESSAGE); // undefined = element absent (as in Novexco's sample)
  const totalRaw = text(r.TOTAL);
  const total = toNumberOrNull(totalRaw);

  const products = asList(r.RESPONSE?.item).map((it) => ({
    code: text(it.PRODUCT_CODE) ?? '',
    status: text(it.PRODUCT_STATUS) ?? null, // null = element absent; '' = documented "active"
    statusPlant: text(it.PRODUCT_STATUS_PLANT) ?? null,
    drop: text(it.DROP) === 'X',
    dropRaw: text(it.DROP) ?? null,
    weight: toNumberOrNull(text(it.WEIGHT)), // unit not documented yet
    productManager: text(it.PRODUCT_MANAGER) ?? null,
    warehouses: asList(it.WAREHOUSE?.item).map((w) => ({
      code: text(w.CODE) ?? '',
      name: text(w.NAME) ?? '',
      quantityRaw: text(w.QUANTITY) ?? null, // null = element absent
      receivingDate: /^\d{4}-\d{2}-\d{2}$/.test(text(w.RECEIVINGDATE) ?? '') ? text(w.RECEIVINGDATE) : null,
    })),
  }));

  return {
    message: message ?? null,
    hasWarning: message !== undefined && message !== '',
    total,
    totalRaw: totalRaw ?? null,
    products,
  };
}
