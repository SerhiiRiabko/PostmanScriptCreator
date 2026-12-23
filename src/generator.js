'use strict';
const axios = require('axios');

const GROQ_URL   = 'https://api.groq.com/openai/v1/chat/completions';
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';

/* ── Strip markdown fences ── */
function stripFences(t) {
  return (t || '').trim()
    .replace(/^```(?:javascript|js)?\n?/i, '').replace(/\n?```$/m, '').trim();
}

/* ── AI call with Groq → Gemini fallback ── */
async function callAI(prompt) {
  if (process.env.GROQ_API_KEY) {
    try {
      const r = await axios.post(GROQ_URL, {
        model: 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 700, temperature: 0.2,
      }, { headers: { Authorization: 'Bearer ' + process.env.GROQ_API_KEY, 'Content-Type': 'application/json' }, timeout: 25000 });
      return stripFences(r.data.choices[0].message.content);
    } catch (e) { console.warn('[generator] Groq failed:', e.message); }
  }
  if (process.env.GEMINI_API_KEY) {
    try {
      // Key in a header, not the URL, so it never ends up in logs or error messages.
      const r = await axios.post(GEMINI_URL, {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 700, temperature: 0.2 },
      }, { headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY, 'Content-Type': 'application/json' }, timeout: 25000 });
      return stripFences(r.data.candidates[0].content.parts[0].text);
    } catch (e) { console.warn('[generator] Gemini failed:', e.message); }
  }
  throw new Error('No AI provider available. Check GROQ_API_KEY or GEMINI_API_KEY.');
}

/* ── Generate from URL/cURL + description (main workflow) ── */
async function generateScriptFromInput(input, description) {
  const isCurl = input.trim().toLowerCase().startsWith('curl');
  const context = isCurl
    ? 'cURL command:\n' + input
    : input;

  const prompt =
    'You are a Postman expert. Generate a Postman test script (JavaScript) for this request:\n\n'
    + context
    + (description ? '\n\nTesting requirements / expected behavior:\n' + description : '')
    + '\n\nRules:'
    + '\n- Use pm.test() and pm.expect() with Chai assertions'
    + '\n- Check status code (infer from HTTP method and description; default 200)'
    + '\n- Check pm.response.responseTime is below 2000'
    + '\n- If JSON response expected: parse and validate key fields mentioned in requirements'
    + '\n- If description mentions specific values, assert them'
    + '\n- Keep code clean and concise'
    + '\n- Return ONLY JavaScript code — no markdown fences, no explanation, no comments about what the code does';

  return callAI(prompt);
}

/* ── Generate pre-request + test scripts for imported Postman request ── */
async function generateScripts(request, options = {}) {
  const { generatePreRequest = true, generateTests = true, extraInstructions = '' } = options;
  const summary = buildRequestSummary(request);
  const results = {};
  if (generatePreRequest) {
    results.prerequest = await callAI(
      'Generate a Postman pre-request script (JS) for:\n' + summary
      + (extraInstructions ? '\nExtra: ' + extraInstructions : '')
      + '\nReturn ONLY JS code, no fences, no explanation.'
    );
  }
  if (generateTests) {
    results.test = await callAI(
      'Generate Postman test assertions (pm.test/pm.expect) for:\n' + summary
      + (extraInstructions ? '\nExtra: ' + extraInstructions : '')
      + '\nReturn ONLY JS code, no fences, no explanation.'
    );
  }
  return results;
}

function buildRequestSummary(req) {
  const lines = [
    'Method: ' + (req.request?.method || 'GET'),
    'URL: ' + getUrl(req),
  ];
  const headers = req.request?.header || [];
  if (headers.length) lines.push('Headers: ' + headers.map(h => h.key + ': ' + h.value).join(', '));
  const body = req.request?.body;
  if (body?.raw) lines.push('Body: ' + body.raw.slice(0, 300));
  return lines.join('\n');
}

function getUrl(req) {
  const u = req.request?.url;
  if (!u) return '';
  if (typeof u === 'string') return u;
  return u.raw || ((u.host || []).join('.') + '/' + (u.path || []).join('/'));
}

module.exports = { generateScriptFromInput, generateScripts };
