'use strict';
require('dotenv').config();
const express = require('express');
const multer  = require('multer');
const path    = require('path');
const { generateScripts }           = require('./src/generator');
const { injectScripts, flattenRequests } = require('./src/injector');

const app  = express();
const PORT = process.env.PORT || 3001;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

/* ── GET /api/parse  ── upload collection → list of requests */
app.post('/api/parse', upload.single('collection'), (req, res) => {
  try {
    const col = JSON.parse(req.file.buffer.toString('utf8'));
    const reqs = flattenRequests(col.item || []);
    res.json({
      name: col.info?.name || 'Collection',
      requests: reqs.map(r => ({
        id: r.id,
        name: r.name,
        method: r.request?.method || 'GET',
        url: getUrlStr(r),
      })),
    });
  } catch (e) {
    res.status(400).json({ error: 'Invalid collection JSON: ' + e.message });
  }
});

/* ── POST /api/generate  ── generate scripts for selected requests */
app.post('/api/generate', upload.single('collection'), async (req, res) => {
  try {
    const col = JSON.parse(req.file.buffer.toString('utf8'));
    const reqs = flattenRequests(col.item || []);

    const selectedIds  = JSON.parse(req.body.selectedIds  || '[]');
    const generatePre  = req.body.generatePreRequest !== 'false';
    const generateTest = req.body.generateTests     !== 'false';
    const extra        = req.body.extraInstructions || '';

    const targets = selectedIds.length ? reqs.filter(r => selectedIds.includes(r.id)) : reqs;
    if (!targets.length) return res.status(400).json({ error: 'No requests selected' });

    const scriptMap = {};
    const progress  = [];

    for (const req of targets) {
      try {
        const scripts = await generateScripts(req, { generatePreRequest: generatePre, generateTests: generateTest, extraInstructions: extra });
        scriptMap[req.id] = scripts;
        progress.push({ id: req.id, name: req.name, status: 'ok' });
      } catch (e) {
        progress.push({ id: req.id, name: req.name, status: 'error', error: e.message });
      }
    }

    const updated = injectScripts(col, scriptMap);
    res.json({ collection: updated, progress });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function getUrlStr(r) {
  const u = r.request?.url;
  if (!u) return '';
  if (typeof u === 'string') return u;
  return u.raw || '';
}

app.listen(PORT, () => console.log(`PostmanScriptCreator running on port ${PORT}`));
