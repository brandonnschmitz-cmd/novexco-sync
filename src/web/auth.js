// Login for the management screen: one owner password, set as ADMIN_PASSWORD in the
// hosting provider's secret settings. Sessions live in memory (a restart logs you out).

import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const SESSION_HOURS = 12;
const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;

export class Auth {
  constructor(password, { now = () => Date.now() } = {}) {
    if (!password || password.length < 16) {
      throw new Error('ADMIN_PASSWORD must be set and at least 16 characters long');
    }
    this.salt = randomBytes(16);
    this.hash = scryptSync(password, this.salt, 32); // keep only a hash in memory
    this.sessions = new Map(); // id -> { expires, csrf }
    this.failures = new Map(); // ip -> { count, until }
    this.now = now;
  }

  locked(ip) {
    const f = this.failures.get(ip);
    return Boolean(f && f.until && f.until > this.now());
  }

  login(ip, password) {
    if (this.locked(ip)) return { ok: false, reason: 'Too many attempts. Try again in 15 minutes.' };
    const ok = typeof password === 'string' && password.length > 0 &&
      timingSafeEqual(scryptSync(password, this.salt, 32), this.hash);
    if (!ok) {
      const f = this.failures.get(ip) || { count: 0, until: 0 };
      f.count += 1;
      if (f.count >= MAX_FAILURES) { f.until = this.now() + LOCK_MINUTES * 60_000; f.count = 0; }
      this.failures.set(ip, f);
      return { ok: false, reason: 'Wrong password.' };
    }
    this.failures.delete(ip);
    const id = randomBytes(32).toString('base64url');
    const session = { expires: this.now() + SESSION_HOURS * 3600_000, csrf: randomBytes(24).toString('base64url') };
    this.sessions.set(id, session);
    return { ok: true, id, session };
  }

  session(id) {
    if (!id) return null;
    const s = this.sessions.get(id);
    if (!s) return null;
    if (s.expires < this.now()) { this.sessions.delete(id); return null; }
    return s;
  }

  logout(id) { this.sessions.delete(id); }

  checkCsrf(session, token) {
    if (!session || typeof token !== 'string' || token.length !== session.csrf.length) return false;
    return timingSafeEqual(Buffer.from(token), Buffer.from(session.csrf));
  }
}
