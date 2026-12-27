// Small in-memory rate limiter. Counts live in one process, so on serverless
// each instance keeps its own: this slows abuse down rather than capping it
// exactly.
const MAX_KEYS = 10000;

export function rateLimiter({ max, windowMs }) {
  const hits = new Map(); // key -> { n, since }
  const current = (key) => {
    const now = Date.now();
    let rec = hits.get(key);
    if (!rec || now - rec.since > windowMs) {
      // Bound memory: drop expired entries, then the oldest if still full.
      if (hits.size >= MAX_KEYS) {
        for (const [k, v] of hits) if (now - v.since > windowMs) hits.delete(k);
        if (hits.size >= MAX_KEYS) hits.delete(hits.keys().next().value);
      }
      rec = { n: 0, since: now };
      hits.set(key, rec);
    }
    return rec;
  };
  return {
    blocked: (key) => current(key).n >= max,
    record: (key) => { current(key).n++; },
    reset: (key) => { hits.delete(key); },
    // Count this request and report whether it is over the limit.
    over: (key) => ++current(key).n > max,
  };
}

// The caller's address. Vercel overwrites x-forwarded-for with the real client
// address; elsewhere the header is only trusted when TRUST_PROXY is set (see
// server/index.js), because anyone can send it.
export const clientIp = (req) => req.ip || req.socket.remoteAddress || 'unknown';
