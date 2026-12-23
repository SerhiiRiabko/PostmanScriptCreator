'use strict';
/*
 * Login/password auth without extra dependencies.
 *  - Passwords: scrypt with a per-user random salt, compared in constant time.
 *  - Session: stateless cookie "<payload>.<HMAC-SHA256>" signed with SESSION_SECRET.
 *    The payload carries a fingerprint of the user's password hash, so changing
 *    or deleting a user ends all of their sessions at once.
 *  - Users live in data/users.json and are managed only from the server shell
 *    (scripts/user.js); there is no public sign-up.
 */
const crypto = require('crypto');
const fs     = require('fs');
const path   = require('path');

const USERS_FILE  = path.join(__dirname, '..', 'data', 'users.json');
const COOKIE_NAME = 'psc_session';
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };

const USERNAME_RE = /^[a-zA-Z0-9._-]{3,32}$/;
const MIN_PASSWORD = 10;
const MAX_PASSWORD = 256;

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
    if (fs.existsSync(USERS_FILE)) return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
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

function validateUsername(u) { return typeof u === 'string' && USERNAME_RE.test(u); }
function validatePassword(p) {
  return typeof p === 'string' && p.length >= MIN_PASSWORD && p.length <= MAX_PASSWORD;
}

/* Returns the username on success, null otherwise. Always does one scrypt. */
function checkCredentials(username, password) {
  if (typeof username !== 'string' || typeof password !== 'string' || password.length > MAX_PASSWORD) {
    verifyPassword('x', DUMMY_HASH);
    return null;
  }
  const user = loadUsers().users[username];
  const ok = verifyPassword(password, user ? user.hash : DUMMY_HASH);
  return ok && user ? username : null;
}

/* ── Session cookie ── */
function secret() { return process.env.SESSION_SECRET; }

function fingerprint(hash) {
  return crypto.createHash('sha256').update(String(hash)).digest('base64url').slice(0, 16);
}

function sign(data) {
  return crypto.createHmac('sha256', secret()).update(data).digest('base64url');
}

function createSessionToken(username) {
  const user = loadUsers().users[username];
  const ttlHours = Number(process.env.SESSION_TTL_HOURS) || 12;
  const payload = Buffer.from(JSON.stringify({
    u: username,
    v: fingerprint(user && user.hash),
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
  const user = loadUsers().users[data.u];
  if (!user || fingerprint(user.hash) !== data.v) return null;   // user removed or password changed
  return data.u;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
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
  const count = Object.keys(loadUsers().users).length;
  if (!count) console.warn('[auth] no users yet. Add one: node scripts/user.js add <login>');
}

module.exports = {
  hashPassword, checkCredentials, loadUsers, saveUsers,
  validateUsername, validatePassword, MIN_PASSWORD,
  setSessionCookie, clearSessionCookie, currentUser, requireAuth, checkSecretOrExit,
};
