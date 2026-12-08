// Append-only change log (one JSON object per line) for troubleshooting and recovery.
// Never contains credentials: callers pass only SKUs, IDs, old/new values and messages.

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export class AuditLog {
  constructor(path) { this.path = path; }

  async write(entry) {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8');
  }

  async read({ limit = 500 } = {}) {
    let text;
    try { text = await readFile(this.path, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return text.trim().split('\n').filter(Boolean).slice(-limit).map((l) => JSON.parse(l));
  }
}
