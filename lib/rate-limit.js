'use strict';
/**
 * Minimal in-memory rate limiter (fixed window). One Railway instance → memory is enough.
 * Counters reset on restart; that is acceptable for abuse protection.
 */
const buckets = new Map();

function hit(key, limit, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    b = { count: 0, resetAt: now + windowMs };
    buckets.set(key, b);
  }
  b.count++;
  return {
    ok: b.count <= limit,
    remaining: Math.max(0, limit - b.count),
    retryAfterSec: Math.ceil((b.resetAt - now) / 1000),
  };
}

/** Undo one hit (e.g. successful login should not count against the failure budget). */
function forgive(key) {
  const b = buckets.get(key);
  if (b && b.count > 0) b.count--;
}

function reset() { buckets.clear(); }

/** Drop a single counter (e.g. unlock an account after a successful password reset). */
function clear(key) { buckets.delete(key); }

const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
}, 60 * 1000);
sweeper.unref();

/**
 * Express middleware factory.
 * keyFn(req) → string|null (null = skip limiting for this request).
 */
function limiter({ name, limit, windowMs, keyFn, error = 'rate_limited' }) {
  return (req, res, next) => {
    const id = keyFn(req);
    if (id == null) return next();
    const r = hit(`${name}:${id}`, limit, windowMs);
    if (!r.ok) {
      res.set('Retry-After', String(r.retryAfterSec));
      return res.status(429).json({ error, retryAfter: r.retryAfterSec });
    }
    next();
  };
}

module.exports = { hit, forgive, limiter, reset, clear };
