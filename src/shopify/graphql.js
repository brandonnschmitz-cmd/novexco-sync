// Shopify GraphQL Admin API client.
// Verified against shopify.dev on 2026-12-08:
//   - API version 2026-10 is the latest stable (supported until 2027-10-16).
//   - Dev Dashboard app + client credentials grant: POST https://{shop}.myshopify.com/admin/oauth/access_token
//     (grant_type=client_credentials, client_id, client_secret), token lasts 24 h (expires_in 86399).
//   - Requests: POST /admin/api/{version}/graphql.json with header X-Shopify-Access-Token.
//   - Cost-based rate limit reported in extensions.cost.throttleStatus; THROTTLED error code.
//   - A mutation succeeded only if there are no top-level errors AND userErrors is empty.

export const API_VERSION = '2026-10';

export class ShopifyError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ShopifyError';
    this.details = details;
  }
}

export function shopifyConfigFromEnv(env = process.env) {
  const cfg = {
    shop: (env.SHOPIFY_SHOP || '').replace(/\.myshopify\.com$/, ''),
    clientId: env.SHOPIFY_CLIENT_ID,
    clientSecret: env.SHOPIFY_CLIENT_SECRET,
  };
  const missing = Object.entries(cfg).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new Error(`Missing Shopify settings: ${missing.join(', ')}`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(cfg.shop)) throw new Error('SHOPIFY_SHOP must be the store subdomain, e.g. my-store');
  return cfg;
}

export class ShopifyClient {
  constructor(cfg, opts = {}) {
    this.cfg = cfg;
    this.fetch = opts.fetch || globalThis.fetch;
    this.sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now || (() => Date.now());
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.base = `https://${cfg.shop}.myshopify.com`;
    this.token = null;
    this.tokenExpires = 0;
    this.available = null; // last known throttle bucket
    this.restoreRate = null;
  }

  async #token() {
    // Refresh 10 minutes before expiry.
    if (this.token && this.now() < this.tokenExpires - 600_000) return this.token;
    const res = await this.fetch(`${this.base}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.cfg.clientId,
        client_secret: this.cfg.clientSecret,
      }).toString(),
    });
    const text = await res.text();
    if (!res.ok) throw new ShopifyError(`Shopify sign-in failed (HTTP ${res.status})`, { status: res.status, body: text.slice(0, 300) });
    let json;
    try { json = JSON.parse(text); } catch { throw new ShopifyError('Shopify sign-in returned unreadable data'); }
    if (!json.access_token) throw new ShopifyError('Shopify sign-in returned no token');
    this.token = json.access_token;
    this.tokenExpires = this.now() + (Number(json.expires_in) || 86399) * 1000;
    this.scopes = String(json.scope || '').split(',').filter(Boolean);
    return this.token;
  }

  /**
   * Run a query or mutation. Retries throttling, 5xx and network errors.
   * Mutations are only retried when the caller marks them safe (idempotency key or read-only).
   */
  async request(query, variables = {}, { retrySafe = true, expectedCost = 50 } = {}) {
    let lastErr;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      // Wait if the last response said the bucket is nearly empty.
      if (this.available !== null && this.restoreRate && this.available < expectedCost) {
        await this.sleep(Math.ceil(((expectedCost - this.available) / this.restoreRate) * 1000) + 100);
        this.available = expectedCost;
      }
      const token = await this.#token();
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
      let res, text;
      try {
        res = await this.fetch(`${this.base}/admin/api/${API_VERSION}/graphql.json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
          body: JSON.stringify({ query, variables }),
          signal: ctl.signal,
        });
        text = await res.text();
      } catch (e) {
        lastErr = new ShopifyError(e.name === 'AbortError' ? 'Shopify request timed out' : 'Network error calling Shopify', { attempt });
        if (!retrySafe) throw lastErr;
        await this.sleep(backoff(attempt));
        continue;
      } finally {
        clearTimeout(timer);
      }

      if (res.status === 401 || res.status === 403) {
        this.token = null; // force a new token once
        lastErr = new ShopifyError(`Shopify refused access (HTTP ${res.status})`, { status: res.status });
        if (attempt >= 2) throw lastErr;
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        lastErr = new ShopifyError(`Shopify HTTP ${res.status}`, { status: res.status });
        if (!retrySafe) throw lastErr;
        const ra = Number(res.headers?.get?.('retry-after'));
        await this.sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : backoff(attempt));
        continue;
      }
      let json;
      try { json = JSON.parse(text); } catch { throw new ShopifyError(`Shopify returned unreadable data (HTTP ${res.status})`); }

      const ts = json.extensions?.cost?.throttleStatus;
      if (ts) { this.available = ts.currentlyAvailable; this.restoreRate = ts.restoreRate; }

      if (json.errors?.length) {
        const codes = json.errors.map((e) => e.extensions?.code).filter(Boolean);
        if (codes.includes('THROTTLED')) {
          lastErr = new ShopifyError('Shopify throttled the request', { codes });
          await this.sleep(backoff(attempt));
          continue;
        }
        throw new ShopifyError('Shopify returned errors', { codes, messages: json.errors.map((e) => e.message).slice(0, 5) });
      }
      return json.data;
    }
    throw lastErr;
  }
}

function backoff(attempt) {
  return Math.min(30_000, 1_000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500);
}
