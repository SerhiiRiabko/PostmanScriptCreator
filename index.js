'use strict';
require('dotenv').config();
const express = require('express');
const multer  = require('multer');
const fs      = require('fs');
const path    = require('path');
const crypto  = require('crypto');
const { generateScriptFromInput } = require('./src/generator');
const { flattenRequests } = require('./src/injector');
const auth = require('./src/auth');
const {
  securityHeaders, sameOrigin, clientIp, createLimiter, rateLimit,
  ValidationError, str, uuidParams,
} = require('./src/security');

auth.checkSecretOrExit();

const app    = express();
const PORT   = Number(process.env.PORT) || 3001;
const HOST   = process.env.HOST || '127.0.0.1';   // only nginx should reach the app
const PUBLIC = path.join(__dirname, 'public');
const DATA_FILE = path.join(__dirname, 'data', 'collections.json');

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

function loadData() {
  try { if (fs.existsSync(DATA_FILE)) return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch (e) { console.error('[data] cannot read collections:', e.message); }
  return { collections: [] };
}
function saveData(d) {
  const dir = path.dirname(DATA_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = DATA_FILE + '.tmp';            // write-then-rename: no half-written file on crash
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, DATA_FILE);
}

/* ══════════ Public: login / logout ══════════ */
const failedByIp   = createLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
const failedByUser = createLimiter({ windowMs: 15 * 60 * 1000, max: 10 });

app.get('/login', (req, res) => {
  if (auth.currentUser(req)) return res.redirect(302, './');
  res.sendFile(path.join(PUBLIC, 'login.html'));
});
app.get('/login.js', (req, res) => res.sendFile(path.join(PUBLIC, 'login.js')));

app.post('/login', (req, res) => {
  const ip = clientIp(req);
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const userKey = username.toLowerCase().slice(0, 64);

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
  failedByUser.reset(userKey);
  auth.setSessionCookie(res, user);
  console.log('[auth] login "%s" from %s', user, ip);
  res.json({ ok: true });
});

app.post('/logout', (req, res) => {
  auth.clearSessionCookie(res);
  res.json({ ok: true });
});

/* ══════════ Everything below requires a session ══════════ */
app.use(auth.requireAuth);
app.use(express.static(PUBLIC, { index: 'index.html' }));
app.param('id', uuidParams);
app.param('rid', uuidParams);

app.get('/api/me', (req, res) => res.json({ user: req.user }));

/* ── Collections list ── */
app.get('/api/collections', (req, res) => {
  const d = loadData();
  res.json(d.collections.map((c, i) => ({
    id: c.id, num: i + 1, name: c.name,
    requestCount: (c.requests || []).length,
    createdAt: c.createdAt,
  })));
});

/* ── Create or import collection ── */
app.post('/api/collections', upload.single('file'), (req, res) => {
  const d = loadData();
  if (d.collections.length >= LIMITS.collections) return res.status(400).json({ error: 'Collections limit reached' });
  const name = str(req.body.name, { max: LIMITS.name, field: 'name' }).trim();
  const col = { id: uid(), name: name || 'New Collection', createdAt: new Date().toISOString(), requests: [] };
  if (req.file) {
    let pc;
    try { pc = JSON.parse(req.file.buffer.toString('utf8')); }
    catch { return res.status(400).json({ error: 'Invalid Postman JSON' }); }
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

/* ── Get collection detail ── */
app.get('/api/collections/:id', (req, res) => {
  const col = loadData().collections.find(c => c.id === req.params.id);
  if (!col) return res.status(404).json({ error: 'Not found' });
  res.json(col);
});

/* ── Delete collection ── */
app.delete('/api/collections/:id', (req, res) => {
  const d = loadData();
  d.collections = d.collections.filter(c => c.id !== req.params.id);
  saveData(d);
  res.json({ ok: true });
});

/* ── Rename collection ── */
app.patch('/api/collections/:id', (req, res) => {
  const d = loadData();
  const col = d.collections.find(c => c.id === req.params.id);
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
  const col = d.collections.find(c => c.id === req.params.id);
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
  const col = d.collections.find(c => c.id === req.params.id);
  if (!col) return res.status(404).json({ error: 'Not found' });
  col.requests = col.requests.filter(r => r.id !== req.params.rid);
  saveData(d);
  res.json({ ok: true });
});

/* ── Export collection as Postman JSON ── */
app.get('/api/collections/:id/export', (req, res) => {
  const col = loadData().collections.find(c => c.id === req.params.id);
  if (!col) return res.status(404).json({ error: 'Not found' });
  const exported = {
    info: { name: col.name, schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: (col.requests || []).map(r => ({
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
  if (err instanceof ValidationError) return res.status(400).json({ error: err.message });
  if (err instanceof multer.MulterError) return res.status(400).json({ error: 'Upload rejected: ' + err.code });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  console.error('[error]', err);
  res.status(500).json({ error: 'Internal error' });
});

/* ── Helpers ── */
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
