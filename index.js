'use strict';
require('dotenv').config();
const express = require('express');
const multer  = require('multer');
const fs      = require('fs');
const path    = require('path');
const { generateScriptFromInput, generateScripts } = require('./src/generator');
const { flattenRequests } = require('./src/injector');

const app    = express();
const PORT   = process.env.PORT || 3001;
const DATA_FILE = path.join(__dirname, 'data', 'collections.json');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function uid() { return require('crypto').randomUUID(); }

function loadData() {
  try { if (fs.existsSync(DATA_FILE)) return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch {}
  return { collections: [] };
}
function saveData(d) {
  const dir = path.dirname(DATA_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(d, null, 2));
}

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
  const col = { id: uid(), name: req.body.name || 'New Collection', createdAt: new Date().toISOString(), requests: [] };
  if (req.file) {
    try {
      const pc = JSON.parse(req.file.buffer.toString('utf8'));
      col.name = req.body.name || pc.info?.name || 'Imported Collection';
      const items = flattenRequests(pc.item || []);
      col.requests = items.map(item => ({
        id: uid(), name: item.name,
        input: getUrlStr(item), description: '',
        script: extractScripts(item), createdAt: new Date().toISOString(),
      }));
    } catch (e) { return res.status(400).json({ error: 'Invalid Postman JSON: ' + e.message }); }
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
  if (req.body.name) col.name = req.body.name;
  saveData(d);
  res.json(col);
});

/* ── Generate script from URL/cURL + description ── */
app.post('/api/generate', async (req, res) => {
  const { input, description } = req.body;
  if (!input?.trim()) return res.status(400).json({ error: 'Input required' });
  try {
    const script = await generateScriptFromInput(input.trim(), description || '');
    res.json({ script });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* ── Add request to collection ── */
app.post('/api/collections/:id/requests', (req, res) => {
  const d = loadData();
  const col = d.collections.find(c => c.id === req.params.id);
  if (!col) return res.status(404).json({ error: 'Collection not found' });
  const r = {
    id: uid(), name: req.body.name || 'Request',
    input: req.body.input || '', description: req.body.description || '',
    script: req.body.script || '', createdAt: new Date().toISOString(),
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
  res.setHeader('Content-Disposition', `attachment; filename="${col.name.replace(/[^a-z0-9]/gi,'_')}.json"`);
  res.json(exported);
});

function getUrlStr(r) {
  const u = r.request?.url;
  if (!u) return '';
  if (typeof u === 'string') return u;
  const m = r.request?.method || 'GET';
  return m + ' ' + (u.raw || '');
}
function extractScripts(item) {
  const ev = item.event || [];
  const t = ev.find(e => e.listen === 'test');
  const p = ev.find(e => e.listen === 'prerequest');
  const parts = [];
  if (p?.script?.exec?.join('').trim()) parts.push('// Pre-request\n' + p.script.exec.join('\n'));
  if (t?.script?.exec?.join('').trim()) parts.push('// Tests\n' + t.script.exec.join('\n'));
  return parts.join('\n\n');
}
function parseMethod(input) {
  const m = (input || '').match(/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+/i);
  return m ? m[1].toUpperCase() : 'GET';
}
function parseUrl(input) {
  return (input || '').replace(/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+/i, '').split('\n')[0].trim();
}

app.listen(PORT, () => console.log('PostmanScriptCreator running on port ' + PORT));
