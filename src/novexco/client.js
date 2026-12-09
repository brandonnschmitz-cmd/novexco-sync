// Novexco inventory client: https only, shared rate limit, timeouts, safe retries,
// pagination and batching. Credentials come from server configuration only.
//
// A failed call NEVER yields "zero stock": it throws, and the sync leaves Shopify unchanged.

import { buildInventoryRequest } from './request.js';
import { parseInventoryResponse } from './response.js';
import { buildPriceRequest, parsePriceResponse } from './price.js';
import { RateLimiter } from '../ratelimit.js';

export class NovexcoRequestError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'NovexcoRequestError';
    this.details = details;
  }
}

export function configFromEnv(env = process.env) {
  const cfg = {
    baseUrl: env.NOVEXCO_BASE_URL,
    subscriptionKey: env.NOVEXCO_SUBSCRIPTION_KEY,
    customer: env.NOVEXCO_CUSTOMER,
    password: env.NOVEXCO_PASSWORD,
    soldTo: env.NOVEXCO_SOLDTO || undefined,
    bannerNumber: env.NOVEXCO_BANNERNUMBER || undefined,
    requestsPerMinute: Number(env.NOVEXCO_REQUESTS_PER_MINUTE || 35),
  };
  const missing = ['baseUrl', 'subscriptionKey', 'customer', 'password'].filter((k) => !cfg[k]);
  if (missing.length) throw new Error(`Missing Novexco settings: ${missing.join(', ')}`);
  return cfg;
}

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

export class NovexcoClient {
  /**
   * @param {object} cfg from configFromEnv()
   * @param {object} [opts] { fetch, limiter, sleep, timeoutMs, maxAttempts, pageSize, batchSize, log }
   */
  constructor(cfg, opts = {}) {
    let url;
    try { url = new URL(cfg.baseUrl.replace(/\/+$/, '') + '/inventory-request'); }
    catch { throw new Error('NOVEXCO_BASE_URL is not a valid URL'); }
    if (url.protocol !== 'https:') {
      // Credentials travel inside the request body; refuse to send them unencrypted.
      throw new Error('NOVEXCO_BASE_URL must use https://');
    }
    if (!(Number.isInteger(cfg.requestsPerMinute) && cfg.requestsPerMinute >= 1 && cfg.requestsPerMinute <= 40)) {
      throw new Error('NOVEXCO_REQUESTS_PER_MINUTE must be between 1 and 40 (Novexco limit)');
    }
    this.url = url.toString();
    this.priceUrl = new URL(cfg.baseUrl.replace(/\/+$/, '') + '/GetPrice').toString();
    this.cfg = cfg;
    this.fetch = opts.fetch || globalThis.fetch;
    this.sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.limiter = opts.limiter || new RateLimiter({ limit: cfg.requestsPerMinute, sleep: this.sleep });
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxAttempts = opts.maxAttempts ?? 4;
    this.pageSize = opts.pageSize ?? 50; // Novexco's own example; maximum not documented
    this.batchSize = opts.batchSize ?? 50; // codes per request; maximum not documented
    this.priceBatchSize = opts.priceBatchSize ?? 100; // 250 codes in one call worked on QA
    this.log = opts.log || (() => {});
  }

  async #post(xml, url = this.url, readFault = parseInventoryResponse) {
    let lastErr;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      await this.limiter.acquire();
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
      try {
        const res = await this.fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'text/xml; charset=utf-8',
            'Ocp-Apim-Subscription-Key': this.cfg.subscriptionKey,
          },
          body: xml,
          signal: ctl.signal,
        });
        const body = await res.text();
        if (res.ok) return body;

        // 400/500 bodies may be SOAP faults; surface the fault text, never the request.
        let fault;
        try { readFault(body); } catch (e) { fault = e.details; }
        lastErr = new NovexcoRequestError(`Novexco HTTP ${res.status}`, { status: res.status, fault, attempt });
        if (!RETRYABLE_STATUS.has(res.status)) throw lastErr;
        const retryAfter = Number(res.headers?.get?.('retry-after'));
        await this.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoff(attempt));
      } catch (e) {
        if (e instanceof NovexcoRequestError && !RETRYABLE_STATUS.has(e.details.status)) throw e;
        if (!(e instanceof NovexcoRequestError)) {
          lastErr = new NovexcoRequestError(
            e.name === 'AbortError' ? 'Novexco request timed out' : 'Network error calling Novexco',
            { cause: e.name === 'AbortError' ? 'timeout' : String(e.message || e).slice(0, 200), attempt },
          );
          await this.sleep(backoff(attempt));
        }
      } finally {
        clearTimeout(timer);
      }
      this.log({ level: 'warn', msg: 'Novexco retry', attempt, error: lastErr?.message });
    }
    throw lastErr;
  }

  /** One page for a set of product codes. */
  async inventoryPage({ products, warehouses, skip = 0, take = this.pageSize }) {
    const xml = buildInventoryRequest({
      customer: this.cfg.customer,
      password: this.cfg.password,
      soldTo: this.cfg.soldTo,
      bannerNumber: this.cfg.bannerNumber,
      products, warehouses, skip, take,
    });
    const body = await this.#post(xml);
    // Throws NovexcoResponseError on faults or unreadable XML. Errors never include the request.
    return parseInventoryResponse(body);
  }

  /**
   * Inventory for many product codes: batches codes, follows pages, and reports
   * which requested codes did not come back (those are held, never zeroed).
   */
  async inventory(codes, { warehouses } = {}) {
    // Results are keyed by the code exactly as the caller gave it (the Shopify SKU).
    // Novexco treats 133 and 000000000000000133 as the same SAP material and replies
    // with the short form (seen on the QA system 2026-12-09), so matching uses normalizeCode().
    const requested = [...new Set(codes.map((c) => String(c).trim()).filter(Boolean))];
    const byNorm = new Map();
    for (const c of requested) {
      const n = normalizeCode(c);
      if (!byNorm.has(n)) byNorm.set(n, []);
      byNorm.get(n).push(c);
    }
    const unique = [...byNorm.keys()];
    const byCode = new Map();
    const warnings = [];
    const duplicates = new Set();

    for (let i = 0; i < unique.length; i += this.batchSize) {
      const batch = unique.slice(i, i + this.batchSize);
      let skip = 0;
      for (let guard = 0; guard < 1000; guard++) {
        const page = await this.inventoryPage({ products: batch, warehouses, skip, take: this.pageSize });
        if (page.hasWarning) warnings.push({ batchStart: i, skip, message: page.message });
        for (const p of page.products) {
          const n = normalizeCode(p.code);
          if (byCode.has(n)) duplicates.add(n);
          byCode.set(n, { ...p, responseWarning: page.hasWarning });
        }
        // Only ask for another page if this one was full, TOTAL (when present) says there is more,
        // and more results are still possible for the codes we asked about. Never trust TOTAL alone.
        const more = page.products.length === this.pageSize
          && (page.total === null || page.total > skip + this.pageSize)
          && skip + this.pageSize < batch.length;
        if (!more) break;
        skip += this.pageSize;
      }
    }

    for (const d of duplicates) byCode.delete(d); // ambiguous -> held and flagged
    const products = new Map();
    const missing = [];
    const dupes = [];
    for (const [n, originals] of byNorm) {
      for (const c of originals) {
        if (duplicates.has(n)) dupes.push(c);
        else if (byCode.has(n)) products.set(c, byCode.get(n));
        else missing.push(c);
      }
    }
    return { products, missing, duplicates: dupes, warnings };
  }

  /**
   * Prices for many product codes. Keyed by the code exactly as the caller gave it.
   * Returns { products: Map code -> rows[], errors: Map code -> message, missing[], warnings[] }.
   * A failed call throws; nothing is ever priced at 0 because of a failure.
   */
  async prices(codes) {
    const requested = [...new Set(codes.map((c) => String(c).trim()).filter(Boolean))];
    const byNorm = new Map();
    for (const c of requested) {
      const n = normalizeCode(c);
      if (!byNorm.has(n)) byNorm.set(n, []);
      byNorm.get(n).push(c);
    }
    const unique = [...byNorm.keys()];
    const rowsByNorm = new Map();
    const errByNorm = new Map();
    const warnings = [];
    for (let i = 0; i < unique.length; i += this.priceBatchSize) {
      const batch = unique.slice(i, i + this.priceBatchSize);
      const xml = buildPriceRequest({ customer: this.cfg.customer, password: this.cfg.password, soldTo: this.cfg.soldTo, materials: batch });
      const page = parsePriceResponse(await this.#post(xml, this.priceUrl, parsePriceResponse));
      if (page.hasWarning) warnings.push({ batchStart: i, message: page.message });
      for (const row of page.rows) {
        const n = normalizeCode(row.material);
        if (!rowsByNorm.has(n)) rowsByNorm.set(n, []);
        rowsByNorm.get(n).push({ ...row, responseWarning: page.hasWarning });
      }
      for (const e of page.errors) errByNorm.set(normalizeCode(e.material), e.error);
    }
    const products = new Map();
    const errors = new Map();
    const missing = [];
    for (const [n, originals] of byNorm) {
      for (const c of originals) {
        if (errByNorm.has(n)) errors.set(c, errByNorm.get(n));
        else if (rowsByNorm.has(n)) products.set(c, rowsByNorm.get(n));
        else missing.push(c);
      }
    }
    return { products, errors, missing, warnings };
  }
}

/** "000000000000000133" and "133" are the same SAP material number. Non-numeric codes are kept as-is. */
export function normalizeCode(code) {
  const s = String(code).trim();
  return /^\d+$/.test(s) ? (s.replace(/^0+/, '') || '0') : s.toUpperCase();
}

function backoff(attempt) {
  const base = Math.min(30_000, 2_000 * 2 ** (attempt - 1));
  return base + Math.floor(Math.random() * 1000);
}
