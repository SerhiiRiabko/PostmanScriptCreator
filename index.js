'use strict';
require('dotenv').config();
const express = require('express');
const multer  = require('multer');
const path    = require('path');
const crypto  = require('crypto');
const { generateScriptFromInput } = require('./src/generator');
const { flattenRequests } = require('./src/injector');
const { importSwagger, FetchError } = require('./src/swagger');
const { convert, isSpec, toPostmanItem, SpecError } = require('./src/openapi');
const auth = require('./src/auth');
const mailer = require('./src/mailer');
const { createAccountRouter } = require('./src/account');
const { createAdminRouter } = require('./src/admin');
const { loadData, saveData, ownedBy, findOwned } = require('./src/collections');
const {
  securityHeaders, sameOrigin, clientIp, createLimiter, rateLimit,
  ValidationError, str, uuidParams,
} = require('./src/security');

auth.checkSecretOrExit();
mailer.checkConfig();
loadData();   // runs the ownerless-collections migration (or its warning) at startup

const app    = express();
const PORT   = Number(process.env.PORT) || 3001;
const HOST   = process.env.HOST || '127.0.0.1';   // only nginx should reach the app
const PUBLIC = path.join(__dirname, 'public');

// Per user: collections is the most one login may own.
const LIMITS = {
  name: 200, input: 20000, description: 5000, script: 50000,
  importRequests: 2000, collections: 500, requestsPerCollection: 2000,
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 5 },
  fileFilter: (req, file, cb) => /\.json$/i.test(file.originalname)
    ? cb(null, true)
    : cb(new ValidationError('Only .json files can be imported')),
});

app.disable('x-powered-by');
app.use(securityHeaders);
app.use(express.json({ limit: '200kb' }));
app.use(sameOrigin);

const uid = () => crypto.randomUUID();

/* ══════════ Public: auth pages, login / logout, sign-up, password reset ══════════ */
const failedByIp   = createLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
const failedByUser = createLimiter({ windowMs: 15 * 60 * 1000, max: 10 });

// Pages reachable without a session. login/register/forgot bounce a logged-in user to the app.
const AUTH_PAGES = {
  login:    { file: 'login.html',    bounce: true },
  register: { file: 'register.html', bounce: true },
  forgot:   { file: 'forgot.html',   bounce: true },
  reset:    { file: 'reset.html',    bounce: false },
  confirm:  { file: 'confirm.html',  bounce: false },
};
for (const [name, page] of Object.entries(AUTH_PAGES)) {
  app.get('/' + name, (req, res) => {
    if (page.bounce && auth.currentUser(req)) return res.redirect(302, './');
    res.sendFile(path.join(PUBLIC, page.file));
  });
}
// Static files the public pages need (fixed list: nothing else is served before login).
const PUBLIC_ASSETS = ['auth.css', 'auth-common.js', 'login.js', 'register.js', 'forgot.js', 'reset.js', 'confirm.js'];
app.get(PUBLIC_ASSETS.map(f => '/' + f), (req, res) => res.sendFile(path.join(PUBLIC, req.path.slice(1))));

app.post('/login', (req, res) => {
  const ip = clientIp(req);
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';   // login or email
  const userKey = username.toLowerCase().slice(0, auth.MAX_EMAIL);

  const wait = Math.max(failedByIp.blockedFor(ip), failedByUser.blockedFor(userKey));
  if (wait) {
    res.setHeader('Retry-After', String(wait));
    return res.status(429).json({ error: 'Забагато невдалих спроб. Спробуй через ' + Math.ceil(wait / 60) + ' хв.' });
  }

  const user = auth.checkCredentials(username, req.body?.password);
  if (!user) {
    failedByIp.hit(ip);
    failedByUser.hit(userKey);
    console.warn('[auth] failed login for "%s" from %s', userKey, ip);
    return res.status(401).json({ error: 'Невірний логін або пароль' });
  }
  // Told only after a correct password, so these answers do not reveal anything to a guesser.
  const data = auth.loadUsers();
  const record = auth.getUser(data, user);
  const state = auth.loginState(record);
  if (state === 'blocked') {
    console.warn('[auth] blocked user "%s" tried to log in from %s', user, ip);
    return res.status(403).json({ error: 'Обліковий запис заблоковано. Звернись до адміністратора.', code: 'blocked' });
  }
  if (state === 'email_unconfirmed') {
    return res.status(403).json({
      error: 'Email ще не підтверджено. Перейди за посиланням з листа або надішли лист ще раз.',
      code: 'email_unconfirmed',
    });
  }
  failedByUser.reset(userKey);
  record.lastLoginAt = new Date().toISOString();
  auth.saveUsers(data);
  auth.setSessionCookie(res, user);
  console.log('[auth] login "%s" from %s', user, ip);
  res.json({ ok: true });
});

app.post('/logout', (req, res) => {
  auth.clearSessionCookie(res);
  res.json({ ok: true });
});

app.use(createAccountRouter());   // POST register, confirm, resend-confirmation, forgot, reset

/* ══════════ Everything below requires a session ══════════ */
app.use(auth.requireAuth);

/* Admin panel: page and API for role "admin" only (others: redirect / 403). */
app.get(['/admin', '/admin.html', '/admin.js'], auth.requireAdmin,
  (req, res) => res.sendFile(path.join(PUBLIC, req.path === '/admin.js' ? 'admin.js' : 'admin.html')));
app.use('/api/admin', auth.requireAdmin, createAdminRouter());

app.use(express.static(PUBLIC, { index: 'index.html' }));
app.param('id', uuidParams);
app.param('rid', uuidParams);

app.get('/api/me', (req, res) => {
  res.json({ user: req.user, role: auth.roleOf(auth.getUser(auth.loadUsers(), req.user)) });
});

/*
 * Collections are private: every route below works only on the caller's own ones
 * (owner === req.user). Someone else's id answers 404 exactly like a missing one.
 */

/* ── Collections list ── */
app.get('/api/collections', (req, res) => {
  res.json(ownedBy(loadData(), req.user).map((c, i) => ({
    id: c.id, num: i + 1, name: c.name,
    requestCount: (c.requests || []).length,
    createdAt: c.createdAt,
  })));
});

/* ── Create or import collection ── */
app.post('/api/collections', upload.single('file'), (req, res) => {
  const d = loadData();
  if (ownedBy(d, req.user).length >= LIMITS.collections) return res.status(400).json({ error: 'Collections limit reached' });
  const name = str(req.body.name, { max: LIMITS.name, field: 'name' }).trim();
  const col = { id: uid(), owner: req.user, name: name || 'New Collection', createdAt: new Date().toISOString(), requests: [] };
  if (req.file) {
    let pc;
    try { pc = JSON.parse(req.file.buffer.toString('utf8')); }
    catch { return res.status(400).json({ error: 'Invalid Postman JSON' }); }
    if (isSpec(pc)) {           // a Swagger file, for APIs that are not reachable from the internet
      const made = convert(pc, { limits: LIMITS });
      d.collections.push(fillFromSwagger(col, made, name));
      saveData(d);
      return res.json({ ...col, notes: made.notes });
    }
    if (!pc || typeof pc !== 'object' || !Array.isArray(pc.item)) {
      return res.status(400).json({ error: 'Not a Postman collection (no "item" array)' });
    }
    col.name = name || clip(pc.info?.name, LIMITS.name) || 'Imported Collection';
    const items = flattenRequests(pc.item, { maxDepth: 30, maxItems: LIMITS.importRequests });
    col.requests = items.map(item => ({
      id: uid(),
      name: clip(item.name, LIMITS.name) || 'Request',
      input: clip(getUrlStr(item), LIMITS.input),
      description: '',
      script: clip(extractScripts(item), LIMITS.script),
      createdAt: new Date().toISOString(),
    }));
  }
  d.collections.push(col);
  saveData(d);
  res.json(col);
});

/* ── Swagger / OpenAPI link -> collection with tests and scripts (the token is used once, never stored) ── */
app.post('/api/collections/swagger',
  rateLimit({ windowMs: 10 * 60 * 1000, max: 15, keyFn: req => 'swagger:' + req.user,
    message: 'Забагато спроб. Спробуй через кілька хвилин.' }),
  async (req, res, next) => {
    try {
      const url = str(req.body?.url, { max: 2000, field: 'url' }).trim();
      const token = str(req.body?.token, { max: 8000, field: 'token' });
      if (ownedBy(loadData(), req.user).length >= LIMITS.collections) return res.status(400).json({ error: 'Collections limit reached' });
      const made = await importSwagger(url, token, LIMITS);
      const d = loadData();      // read again: other requests may have saved during the download
      const col = fillFromSwagger({ id: uid(), owner: req.user, name: '', createdAt: new Date().toISOString(), requests: [] }, made);
      d.collections.push(col);
      saveData(d);
      console.log('[swagger] "%s" imported %d request(s) from %s', req.user, col.requests.length, made.host);
      res.json({ id: col.id, name: col.name, requestCount: col.requests.length, notes: made.notes });
    } catch (e) {
      if (e instanceof FetchError) return res.status(422).json({ error: e.message });
      next(e);
    }
  });

/* ── Get collection detail ── */
app.get('/api/collections/:id', (req, res) => {
  const col = findOwned(loadData(), req.user, req.params.id);
  if (!col) return res.status(404).json({ error: 'Not found' });
  res.json(col);
});

/* ── Delete collection ── */
app.delete('/api/collections/:id', (req, res) => {
  const d = loadData();
  const col = findOwned(d, req.user, req.params.id);
  if (!col) return res.status(404).json({ error: 'Not found' });
  d.collections = d.collections.filter(c => c !== col);
  saveData(d);
  res.json({ ok: true });
});

/* ── Rename collection ── */
app.patch('/api/collections/:id', (req, res) => {
  const d = loadData();
  const col = findOwned(d, req.user, req.params.id);
  if (!col) return res.status(404).json({ error: 'Not found' });
  const name = str(req.body.name, { max: LIMITS.name, field: 'name' }).trim();
  if (name) col.name = name;
  saveData(d);
  res.json(col);
});

/* ── Generate script from URL/cURL + description (AI calls cost money: limit per user) ── */
app.post('/api/generate',
  rateLimit({ windowMs: 60 * 1000, max: 15, keyFn: req => 'gen:' + req.user }),
  async (req, res) => {
    let input, description;
    try {
      input = str(req.body.input, { max: LIMITS.input, field: 'input' }).trim();
      description = str(req.body.description, { max: LIMITS.description, field: 'description' });
    } catch (e) { return res.status(400).json({ error: e.message }); }
    if (!input) return res.status(400).json({ error: 'Input required' });
    try {
      const script = await generateScriptFromInput(input, description);
      res.json({ script });
    } catch (e) {
      console.error('[generate]', e.message);
      res.status(502).json({ error: 'AI generation failed, try again later' });
    }
  });

/* ── Add request to collection ── */
app.post('/api/collections/:id/requests', (req, res) => {
  const d = loadData();
  const col = findOwned(d, req.user, req.params.id);
  if (!col) return res.status(404).json({ error: 'Collection not found' });
  if (col.requests.length >= LIMITS.requestsPerCollection) return res.status(400).json({ error: 'Requests limit reached' });
  const r = {
    id: uid(),
    name: str(req.body.name, { max: LIMITS.name, field: 'name' }).trim() || 'Request',
    input: str(req.body.input, { max: LIMITS.input, field: 'input' }),
    description: str(req.body.description, { max: LIMITS.description, field: 'description' }),
    script: str(req.body.script, { max: LIMITS.script, field: 'script' }),
    createdAt: new Date().toISOString(),
  };
  col.requests.push(r);
  saveData(d);
  res.json(r);
});

/* ── Delete request ── */
app.delete('/api/collections/:id/requests/:rid', (req, res) => {
  const d = loadData();
  const col = findOwned(d, req.user, req.params.id);
  if (!col) return res.status(404).json({ error: 'Not found' });
  col.requests = col.requests.filter(r => r.id !== req.params.rid);
  saveData(d);
  res.json({ ok: true });
});

/* ── Export collection as Postman JSON ── */
app.get('/api/collections/:id/export', (req, res) => {
  const col = findOwned(loadData(), req.user, req.params.id);
  if (!col) return res.status(404).json({ error: 'Not found' });
  const exported = {
    ...(col.variables ? { variable: col.variables } : {}),
    ...(col.auth ? { auth: col.auth } : {}),
    info: { name: col.name, schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: groupByFolder(col.requests || [], r => (r.request ? toPostmanItem(r) : {
      id: r.id, name: r.name,
      request: { method: parseMethod(r.input), url: { raw: parseUrl(r.input) } },
      event: r.script ? [{ listen: 'test', script: { type: 'text/javascript', exec: r.script.split('\n') } }] : [],
    })),
  };
  const safeName = String(col.name).replace(/[^a-z0-9]/gi, '_').slice(0, 80) || 'collection';
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}.json"`);
  res.json(exported);
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

/* ── Errors: never leak stack traces or internals ── */
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof ValidationError || err instanceof SpecError) return res.status(400).json({ error: err.message });
  if (err instanceof multer.MulterError) return res.status(400).json({ error: 'Upload rejected: ' + err.code });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  console.error('[error]', err);
  res.status(500).json({ error: 'Internal error' });
});

/* ── Helpers ── */
function fillFromSwagger(col, made, name) {
  const createdAt = new Date().toISOString();
  col.name = name || made.name;
  col.variables = made.variables;
  col.auth = made.auth;
  col.requests = made.requests.map(r => ({ ...r, createdAt }));
  return col;
}
/* Requests with a folder go into Postman folders, the rest stay at the top level. */
function groupByFolder(requests, toItem) {
  const out = [];
  const folders = new Map();
  for (const r of requests) {
    if (!r.folder) { out.push(toItem(r)); continue; }
    if (!folders.has(r.folder)) {
      const f = { name: r.folder, item: [] };
      folders.set(r.folder, f); out.push(f);
    }
    folders.get(r.folder).item.push(toItem(r));
  }
  return out;
}
function clip(v, max) {
  return typeof v === 'string' ? v.slice(0, max) : (typeof v === 'number' ? String(v) : '');
}
function getUrlStr(r) {
  const u = r.request?.url;
  if (!u) return '';
  if (typeof u === 'string') return u;
  const m = typeof r.request?.method === 'string' ? r.request.method : 'GET';
  return m + ' ' + (typeof u.raw === 'string' ? u.raw : '');
}
function execText(ev) {
  const exec = ev?.script?.exec;
  if (Array.isArray(exec)) return exec.filter(l => typeof l === 'string').join('\n');
  return typeof exec === 'string' ? exec : '';
}
function extractScripts(item) {
  const ev = Array.isArray(item.event) ? item.event : [];
  const p = execText(ev.find(e => e?.listen === 'prerequest'));
  const t = execText(ev.find(e => e?.listen === 'test'));
  const parts = [];
  if (p.trim()) parts.push('// Pre-request\n' + p);
  if (t.trim()) parts.push('// Tests\n' + t);
  return parts.join('\n\n');
}
function parseMethod(input) {
  const m = (input || '').match(/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+/i);
  return m ? m[1].toUpperCase() : 'GET';
}
function parseUrl(input) {
  return (input || '').replace(/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+/i, '').split('\n')[0].trim();
}

app.listen(PORT, HOST, () => console.log(`PostmanScriptCreator running on ${HOST}:${PORT}`));
