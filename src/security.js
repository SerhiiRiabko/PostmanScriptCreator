'use strict';
/* HTTP hardening: security headers, CSRF origin check, rate limits, input validation. */

/* ── Security headers (CSP blocks any injected <script> and inline handlers) ── */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

// Auth pages and endpoints: never cached (tokens in query strings, per-user answers).
const NO_STORE_PATHS = new Set([
  '/login', '/logout', '/register', '/forgot', '/reset', '/confirm', '/resend-confirmation', '/admin', '/admin.html',
]);

function securityHeaders(req, res, next) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (req.path.startsWith('/api/') || NO_STORE_PATHS.has(req.path)) res.setHeader('Cache-Control', 'no-store');
  next();
}

/* ── CSRF: state-changing requests must come from this same site ── */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function sameOrigin(req, res, next) {
  if (SAFE_METHODS.has(req.method)) return next();
  const host = req.headers.host;
  const source = req.headers.origin || req.headers.referer;
  if (source) {
    let srcHost;
    try { srcHost = new URL(source).host; } catch { srcHost = null; }
    if (!srcHost || srcHost !== host) return res.status(403).json({ error: 'Cross-site request blocked' });
  } else if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') {
    return res.status(403).json({ error: 'Cross-site request blocked' });
  }
  next();
}

/* ── Client IP behind nginx (only trust X-Real-IP when the request came from localhost) ── */
function clientIp(req) {
  const remote = req.socket.remoteAddress || '';
  const fromProxy = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const real = req.headers['x-real-ip'];
  return fromProxy && typeof real === 'string' && real.length < 64 ? real : remote;
}

/* ── In-memory sliding-window limiter ── */
function createLimiter({ windowMs, max }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, arr] of hits) {
      const fresh = arr.filter(t => now - t < windowMs);
      if (fresh.length) hits.set(k, fresh); else hits.delete(k);
    }
  }, windowMs).unref();

  return {
    /* Seconds to wait if the key is over the limit, 0 otherwise. */
    blockedFor(key) {
      const now = Date.now();
      const arr = (hits.get(key) || []).filter(t => now - t < windowMs);
      hits.set(key, arr);
      return arr.length >= max ? Math.ceil((windowMs - (now - arr[0])) / 1000) : 0;
    },
    hit(key) {
      const arr = hits.get(key) || [];
      arr.push(Date.now());
      hits.set(key, arr);
    },
    reset(key) { hits.delete(key); },
  };
}

function rateLimit({ windowMs, max, keyFn, message = 'Too many requests, try again later' }) {
  const limiter = createLimiter({ windowMs, max });
  return (req, res, next) => {
    const key = keyFn(req);
    const wait = limiter.blockedFor(key);
    if (wait) {
      res.setHeader('Retry-After', String(wait));
      return res.status(429).json({ error: message });
    }
    limiter.hit(key);
    next();
  };
}

/* ── Input validation ── */
class ValidationError extends Error {}

/* Optional string field: undefined/null -> fallback; non-string or too long -> 400. */
function str(value, { max, field, fallback = '' }) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') throw new ValidationError(field + ' must be a string');
  if (value.length > max) throw new ValidationError(field + ' is too long (max ' + max + ' chars)');
  return value;
}

/* Route params must be UUIDs, which is all the app ever generates. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uuidParams(req, res, next, value) {
  if (!UUID_RE.test(value)) return res.status(400).json({ error: 'Invalid id' });
  next();
}

module.exports = {
  securityHeaders, sameOrigin, clientIp, createLimiter, rateLimit,
  ValidationError, str, uuidParams,
};
