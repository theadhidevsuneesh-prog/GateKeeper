// The three building blocks: rate limiting, caching and circuit breaking.

export class TokenBucket {
  constructor({ capacity, refillPerSec }, now = Date.now, maxKeys = 10_000) {
    Object.assign(this, { capacity, refillPerSec, now, maxKeys });
    this.buckets = new Map();
  }

  /** Returns 0 when allowed, otherwise the seconds to wait. */
  take(key) {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.capacity, at: t };
    b.tokens = Math.min(this.capacity, b.tokens + (t - b.at) / 1000 * this.refillPerSec);
    b.at = t;
    this.buckets.delete(key); // re-insert so the oldest key is first
    this.buckets.set(key, b);
    if (this.buckets.size > this.maxKeys) this.buckets.delete(this.buckets.keys().next().value);
    if (b.tokens < 1) return Math.ceil((1 - b.tokens) / this.refillPerSec);
    b.tokens -= 1;
    return 0;
  }
}

export class Cache {
  constructor(maxEntries = 500, now = Date.now) {
    Object.assign(this, { maxEntries, now });
    this.map = new Map();
  }

  get(key) {
    const hit = this.map.get(key);
    if (!hit) return null;
    this.map.delete(key);
    if (hit.expires <= this.now()) return null;
    this.map.set(key, hit); // most recently used goes last
    return hit.value;
  }

  set(key, value, ttlMs) {
    this.map.delete(key);
    this.map.set(key, { value, expires: this.now() + ttlMs });
    if (this.map.size > this.maxEntries) this.map.delete(this.map.keys().next().value);
  }
}

/** closed -> open after repeated failures -> half-open (one trial) -> closed. */
export class Breaker {
  constructor({ threshold = 3, cooldownMs = 5000 } = {}, now = Date.now) {
    Object.assign(this, { threshold, cooldownMs, now });
    this.failures = 0;
    this.openedAt = null;
    this.trial = false;
  }

  get state() {
    if (this.openedAt === null) return 'closed';
    return this.now() - this.openedAt >= this.cooldownMs ? 'half-open' : 'open';
  }

  acquire() {
    if (this.state === 'closed') return true;
    if (this.state === 'open' || this.trial) return false;
    this.trial = true;
    return true;
  }

  success() { this.failures = 0; this.openedAt = null; this.trial = false; }

  failure() {
    this.failures++;
    if (this.trial || this.failures >= this.threshold) this.openedAt = this.now();
    this.trial = false;
  }

  /** The request ended without telling us anything (the client went away). */
  release() { this.trial = false; }
}
