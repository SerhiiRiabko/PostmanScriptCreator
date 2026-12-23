'use strict';
/*
 * Login/password auth without extra dependencies.
 *  - Passwords: scrypt with a per-user random salt, compared in constant time.
 *  - Session: stateless cookie "<payload>.<HMAC-SHA256>" signed with SESSION_SECRET.
 *    The payload carries a fingerprint of the user's password hash (+ session
 *    version), so changing the password, blocking or deleting a user ends all of
 *    their sessions at once. Blocked users are also rejected on every request.
 *  - Users live in data/users.json: { users: { <login>: {
 *      hash, createdAt, updatedAt,
 *      email?, emailConfirmed?, emailConfirmedAt?,     (missing email = "no email")
 *      role?: "admin"|"user",                          (missing = "user")
 *      status?: "active"|"blocked",                    (missing = "active")
 *      sessionVersion?, lastLoginAt?, blockedAt?,
 *      tokens?: { confirm?: {hash, exp}, reset?: {hash, exp} } } } }
 *    Older records without the optional fields keep working unchanged.
 *  - One-time tokens (email confirmation, password reset): 32 random bytes sent by
 *    email; only their SHA-256 is stored. A new token replaces the old one of the
 *    same type, using it deletes it.
 */
const crypto = require('crypto');
const fs     = require('fs');
const path   = require('path');

const USERS_FILE  = path.join(__dirname, '..', 'data', 'users.json');
const COOKIE_NAME = 'psc_session';
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };

const USERNAME_RE = /^[a-zA-Z0-9._-]{3,32}$/;
// Pragmatic address check: ASCII local part (no quotes/brackets), dotted domain.
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const MAX_EMAIL = 254;
// Keys that would hit Object.prototype instead of becoming a normal user entry.
const RESERVED_LOGINS = new Set(['__proto__', 'constructor', 'prototype']);
const MIN_PASSWORD = 10;
const MAX_PASSWORD = 256;

const ROLES = ['admin', 'user'];
const TOKEN_TTL_MS = { confirm: 24 * 3600 * 1000, reset: 3600 * 1000 };
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;   // 32 bytes, base64url

/* ── Password hashing ── */
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = crypto.scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length,
    { N: +N, r: +r, p: +p, maxmem: SCRYPT.maxmem });
  return crypto.timingSafeEqual(actual, expected);
}

// Used when the login does not exist, so a wrong login costs as much time as a wrong password.
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

/* ── Users store ── */
function loadUsers() {
  try {
    if (fs.existsSync(USERS_FILE)) {
      const d = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
      if (d && typeof d.users === 'object' && d.users) return d;
    }
  } catch (e) { console.error('[auth] cannot read users file:', e.message); }
  return { users: {} };
}

function saveUsers(data) {
  const dir = path.dirname(USERS_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = USERS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, USERS_FILE);
}

/* Own entries only: "toString" or "__proto__" must never resolve to a user. */
function getUser(data, login) {
  return typeof login === 'string' && Object.prototype.hasOwnProperty.call(data.users, login)
    ? data.users[login] : null;
}

/* ── Field rules (missing fields of old records get safe defaults) ── */
function roleOf(u)   { return u && u.role === 'admin' ? 'admin' : 'user'; }
function statusOf(u) { return u && u.status === 'blocked' ? 'blocked' : 'active'; }
function emailOf(u)  { return u && typeof u.email === 'string' && u.email ? u.email : null; }
function isEmailConfirmed(u) { return !!(emailOf(u) && u.emailConfirmed === true); }

/* 'ok' | 'blocked' | 'email_unconfirmed'. Users without an email (created in the CLI) may log in. */
function loginState(u) {
  if (statusOf(u) === 'blocked') return 'blocked';
  if (emailOf(u) && !isEmailConfirmed(u)) return 'email_unconfirmed';
  return 'ok';
}

function normalizeEmail(e) { return typeof e === 'string' ? e.trim().toLowerCase() : ''; }
function validateEmail(e) {
  return typeof e === 'string' && e.length <= MAX_EMAIL && EMAIL_RE.test(e);
}
function validateUsername(u) {
  return typeof u === 'string' && USERNAME_RE.test(u) && !RESERVED_LOGINS.has(u);
}
/* A login is either a plain username or an email address (lowercased). */
function validateLogin(l) {
  if (typeof l !== 'string') return false;
  if (l.includes('@')) return validateEmail(l) && l === l.toLowerCase();
  return validateUsername(l);
}
function validatePassword(p) {
  return typeof p === 'string' && p.length >= MIN_PASSWORD && p.length <= MAX_PASSWORD;
}

/* Is this login (case-insensitively) or the same text as someone's email already used? */
function loginInUse(data, login) {
  const l = login.toLowerCase();
  return Object.keys(data.users).some(k => k.toLowerCase() === l || emailOf(data.users[k]) === l);
}
/* Is this email someone's email, or someone's login? */
function emailInUse(data, email, exceptLogin) {
  const e = normalizeEmail(email);
  return Object.keys(data.users).some(k => k !== exceptLogin
    && (emailOf(data.users[k]) === e || k.toLowerCase() === e));
}
function loginByEmail(data, email) {
  const e = normalizeEmail(email);
  return Object.keys(data.users).find(k => emailOf(data.users[k]) === e)
    || Object.keys(data.users).find(k => k.toLowerCase() === e) || null;
}

/* Login OR email -> login key. Exact login first, then email, then a unique case-insensitive login. */
function findLogin(data, identifier) {
  if (typeof identifier !== 'string' || !identifier || identifier.length > MAX_EMAIL) return null;
  if (getUser(data, identifier)) return identifier;
  const lower = identifier.toLowerCase();
  if (lower.includes('@')) {
    const byEmail = Object.keys(data.users).find(k => emailOf(data.users[k]) === lower);
    if (byEmail) return byEmail;
  }
  const ci = Object.keys(data.users).filter(k => k.toLowerCase() === lower);
  return ci.length === 1 ? ci[0] : null;
}

/* Returns the login on a correct password, null otherwise. Always does one scrypt. */
function checkCredentials(identifier, password) {
  if (typeof identifier !== 'string' || typeof password !== 'string' || password.length > MAX_PASSWORD) {
    verifyPassword('x', DUMMY_HASH);
    return null;
  }
  const data = loadUsers();
  const login = findLogin(data, identifier);
  const user = getUser(data, login);
  const ok = verifyPassword(password, user ? user.hash : DUMMY_HASH);
  return ok && user ? login : null;
}

function countActiveAdmins(data, exceptLogin) {
  return Object.keys(data.users).filter(k => k !== exceptLogin
    && roleOf(data.users[k]) === 'admin' && statusOf(data.users[k]) === 'active').length;
}

/* Safe view for the admin panel: never hashes or tokens. */
function publicUser(login, u) {
  return {
    login,
    email: emailOf(u),
    emailConfirmed: isEmailConfirmed(u),
    role: roleOf(u),
    status: statusOf(u),
    createdAt: u.createdAt || null,
    lastLoginAt: u.lastLoginAt || null,
  };
}

/* ── One-time tokens (mutate the user record; the caller saves) ── */
function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

function issueToken(user, type) {
  if (!TOKEN_TTL_MS[type]) throw new Error('unknown token type');
  const token = crypto.randomBytes(32).toString('base64url');
  user.tokens = user.tokens && typeof user.tokens === 'object' ? user.tokens : {};
  user.tokens[type] = { hash: sha256(token), exp: Date.now() + TOKEN_TTL_MS[type] };  // replaces any older one
  return token;
}

/* Finds and deletes the token. Returns the login, or null if unknown / used / expired. */
function consumeToken(data, type, token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token) || !TOKEN_TTL_MS[type]) return null;
  const h = Buffer.from(sha256(token));
  for (const login of Object.keys(data.users)) {
    const t = data.users[login].tokens && data.users[login].tokens[type];
    if (!t || typeof t.hash !== 'string' || t.hash.length !== h.length) continue;
    if (!crypto.timingSafeEqual(Buffer.from(t.hash), h)) continue;
    delete data.users[login].tokens[type];        // single use, and expired ones are cleaned up
    return typeof t.exp === 'number' && t.exp > Date.now() ? login : null;
  }
  return null;
}

function markEmailConfirmed(user) {
  if (!user.emailConfirmed) user.emailConfirmedAt = new Date().toISOString();
  user.emailConfirmed = true;
  if (user.tokens) delete user.tokens.confirm;
}

/* ── Session cookie ── */
function secret() { return process.env.SESSION_SECRET; }

function fingerprint(user) {
  if (!user) return '';
  // sessionVersion is bumped on block; old records without it keep their existing fingerprint.
  const base = user.sessionVersion ? user.hash + '|' + user.sessionVersion : String(user.hash);
  return crypto.createHash('sha256').update(base).digest('base64url').slice(0, 16);
}

function sign(data) {
  return crypto.createHmac('sha256', secret()).update(data).digest('base64url');
}

function createSessionToken(username) {
  const user = getUser(loadUsers(), username);
  const ttlHours = Number(process.env.SESSION_TTL_HOURS) || 12;
  const payload = Buffer.from(JSON.stringify({
    u: username,
    v: fingerprint(user),
    exp: Date.now() + ttlHours * 3600 * 1000,
  })).toString('base64url');
  return payload + '.' + sign(payload);
}

function verifySessionToken(token) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  const sig = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(sign(payload));
  if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
  if (!data || typeof data.u !== 'string' || typeof data.exp !== 'number' || data.exp < Date.now()) return null;
  const user = getUser(loadUsers(), data.u);
  if (!user || fingerprint(user) !== data.v) return null;   // user removed, password changed or blocked
  if (loginState(user) !== 'ok') return null;               // blocked now: rejected on the very next request
  return data.u;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* malformed cookie: ignore */ }
  }
  return out;
}

function cookieAttrs(maxAgeSec) {
  const attrs = [
    'Path=' + (process.env.COOKIE_PATH || '/'),
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=' + maxAgeSec,
  ];
  if (process.env.COOKIE_SECURE === 'true') attrs.push('Secure');
  return attrs.join('; ');
}

function setSessionCookie(res, username) {
  const ttlHours = Number(process.env.SESSION_TTL_HOURS) || 12;
  res.setHeader('Set-Cookie', COOKIE_NAME + '=' + createSessionToken(username) + '; ' + cookieAttrs(ttlHours * 3600));
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', COOKIE_NAME + '=; ' + cookieAttrs(0));
}

function currentUser(req) {
  return verifySessionToken(parseCookies(req.headers.cookie)[COOKIE_NAME]);
}

/* Middleware: everything mounted after it needs a valid session. */
function requireAuth(req, res, next) {
  const user = currentUser(req);
  if (user) { req.user = user; return next(); }
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Unauthorized' });
  // Relative redirect keeps the nginx prefix (/postman/ -> /postman/login).
  return res.redirect(302, relativeToRoot(req.path) + 'login');
}

/* Middleware (after requireAuth): admins only. The role is re-read from disk on every request. */
function requireAdmin(req, res, next) {
  if (roleOf(getUser(loadUsers(), req.user)) === 'admin') return next();
  const p = req.baseUrl + req.path;               // full path even inside a mounted router
  if (p.startsWith('/api/')) return res.status(403).json({ error: 'Forbidden' });
  return res.redirect(302, relativeToRoot(p) || './');
}

// "/a/b" -> "../" so that a redirect from a nested path still lands on <prefix>/login.
function relativeToRoot(p) {
  const depth = Math.max(0, p.split('/').length - 2);
  return depth ? '../'.repeat(depth) : '';
}

function checkSecretOrExit() {
  const s = secret();
  if (!s || s.length < 32) {
    console.error('[auth] SESSION_SECRET is missing or shorter than 32 characters. '
      + 'Generate one: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'base64url\'))"');
    process.exit(1);
  }
  const data = loadUsers();
  const count = Object.keys(data.users).length;
  if (!count) console.warn('[auth] no users yet. Add one: node scripts/user.js add <login>');
  else if (!countActiveAdmins(data)) console.warn('[auth] no active admin. Make one: node scripts/user.js role <login> admin');
}

module.exports = {
  hashPassword, checkCredentials, loadUsers, saveUsers, getUser,
  validateUsername, validateLogin, validateEmail, validatePassword, normalizeEmail,
  MIN_PASSWORD, MAX_PASSWORD, MAX_EMAIL, ROLES,
  roleOf, statusOf, emailOf, isEmailConfirmed, loginState,
  loginInUse, emailInUse, loginByEmail, findLogin, countActiveAdmins, publicUser,
  issueToken, consumeToken, markEmailConfirmed,
  setSessionCookie, clearSessionCookie, currentUser, requireAuth, requireAdmin,
  relativeToRoot, checkSecretOrExit,
};
