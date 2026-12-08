// Sliding-window limiter: at most `limit` starts in any `windowMs`.
// One shared instance per Novexco account. Novexco's documented limit is 40/min per
// customer account; we default to 35 to leave room for anything else using the account.

export class RateLimiter {
  constructor({ limit = 35, windowMs = 60_000, now = () => Date.now(), sleep } = {}) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('limit must be a positive whole number');
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.starts = [];
    this.queue = Promise.resolve();
  }

  /** Resolves when the caller may send one request. Calls are served in order. */
  acquire() {
    const turn = this.queue.then(async () => {
      for (;;) {
        const t = this.now();
        this.starts = this.starts.filter((s) => t - s < this.windowMs);
        if (this.starts.length < this.limit) {
          this.starts.push(t);
          return;
        }
        await this.sleep(this.windowMs - (t - this.starts[0]) + 5);
      }
    });
    this.queue = turn.catch(() => {});
    return turn;
  }
}
