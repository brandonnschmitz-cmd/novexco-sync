// Builds the SOAP request for Novexco's inventory endpoint.
// Structure copied from Novexco's sample request (SAP RFC Z_SD_INVENTORY_RFC).
// Element order follows the sample exactly; SAP RFC services can be order-sensitive.
//
// SECURITY: the returned XML contains the account password. Never log it.
// Use redactRequest() if a request ever has to appear in an error report.

const SOAP_NS = 'http://schemas.xmlsoap.org/soap/envelope/';
const RFC_NS = 'urn:sap-com:document:sap:rfc:functions';

// Documented limits (Novexco docs, "Request Body").
const MAX_LEN = { CUSTOMER: 10, SOLDTO: 10, BANNERNUMBER: 3 };

export function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function el(name, value) {
  if (value === undefined || value === null || value === '') return `<${name}/>`;
  return `<${name}>${escapeXml(value)}</${name}>`;
}

function list(name, codes) {
  if (!codes || codes.length === 0) return `<${name}/>`;
  const items = codes.map((c) => `<item>${el('CODE', c)}</item>`).join('');
  return `<${name}>${items}</${name}>`;
}

function checkLength(field, value) {
  if (value && String(value).length > MAX_LEN[field]) {
    throw new Error(`${field} is longer than the documented maximum of ${MAX_LEN[field]} characters`);
  }
}

function checkInt(field, value) {
  if (value === undefined || value === null) return;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${field} must be a whole number, 0 or more`);
  }
}

/**
 * @param {object} p
 * @param {string} p.customer  required
 * @param {string} p.password  required
 * @param {string} [p.soldTo]
 * @param {string} [p.bannerNumber]
 * @param {string[]} p.products product codes (at least one; we never send an open-ended query)
 * @param {string[]} [p.warehouses] warehouse codes, e.g. ['2913']
 * @param {number} [p.skip]
 * @param {number} [p.take]
 */
export function buildInventoryRequest(p) {
  if (!p.customer) throw new Error('CUSTOMER is required');
  if (!p.password) throw new Error('PASSWORD is required');
  checkLength('CUSTOMER', p.customer);
  checkLength('SOLDTO', p.soldTo);
  checkLength('BANNERNUMBER', p.bannerNumber);
  checkInt('SKIP', p.skip);
  checkInt('TAKE', p.take);
  if (!Array.isArray(p.products) || p.products.length === 0) {
    // Novexco has not said what an empty product list returns (possibly the whole catalog).
    throw new Error('At least one product code is required');
  }
  for (const c of [...p.products, ...(p.warehouses || [])]) {
    if (typeof c !== 'string' || c.trim() === '') throw new Error('Product and warehouse codes must be non-empty text');
  }

  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soap:Envelope xmlns:soap="${SOAP_NS}" xmlns:urn="${RFC_NS}">` +
    `<soap:Body><urn:Z_SD_INVENTORY_RFC>` +
    el('CUSTOMER', p.customer) +
    el('PASSWORD', p.password) +
    el('SOLDTO', p.soldTo) +
    el('BANNERNUMBER', p.bannerNumber) +
    list('LS_PRODUCTS', p.products) +
    list('LS_WAREHOUSES', p.warehouses) +
    el('SKIP', p.skip) +
    el('TAKE', p.take) +
    `</urn:Z_SD_INVENTORY_RFC></soap:Body></soap:Envelope>`
  );
}

/** Replace credential values in any XML text before it goes near a log. */
export function redactRequest(xml) {
  return String(xml)
    .replace(/<PASSWORD>[\s\S]*?<\/PASSWORD>/g, '<PASSWORD>[REDACTED]</PASSWORD>')
    .replace(/<CUSTOMER>[\s\S]*?<\/CUSTOMER>/g, '<CUSTOMER>[REDACTED]</CUSTOMER>');
}
