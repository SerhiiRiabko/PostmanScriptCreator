'use strict';
const axios = require('axios');

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';

async function generateScripts(request, options = {}) {
  const { generatePreRequest = true, generateTests = true, extraInstructions = '' } = options;

  const requestSummary = buildRequestSummary(request);
  const results = {};

  if (generatePreRequest) {
    results.prerequest = await callAI(buildPreRequestPrompt(requestSummary, extraInstructions));
  }
  if (generateTests) {
    results.test = await callAI(buildTestPrompt(requestSummary, extraInstructions));
  }

  return results;
}

function buildRequestSummary(req) {
  const lines = [
    `Method: ${req.request?.method || 'GET'}`,
    `URL: ${getUrl(req)}`,
  ];
  const headers = req.request?.header || [];
  if (headers.length) lines.push(`Headers: ${headers.map(h => h.key + ':' + h.value).join(', ')}`);
  const body = req.request?.body;
  if (body?.raw) lines.push(`Body (raw): ${body.raw.slice(0, 300)}`);
  return lines.join('\n');
}

function getUrl(req) {
  const u = req.request?.url;
  if (!u) return '';
  if (typeof u === 'string') return u;
  return u.raw || ((u.host || []).join('.') + '/' + (u.path || []).join('/'));
}

function buildPreRequestPrompt(summary, extra) {
  return 'You are a Postman expert. Generate a Postman pre-request script (JavaScript) for this API request:\n\n'
    + summary + (extra ? '\n\nExtra requirements: ' + extra : '')
    + '\n\nRules:\n- Use pm.environment.set() or pm.collectionVariables.set() for variables\n'
    + '- Add auth token refresh logic if Bearer token detected\n'
    + '- Add timestamp/nonce if needed\n'
    + '- Return ONLY JavaScript code, no markdown, no explanation';
}

function buildTestPrompt(summary, extra) {
  return 'You are a Postman expert. Generate Postman test scripts (JavaScript) for this API request:\n\n'
    + summary + (extra ? '\n\nExtra requirements: ' + extra : '')
    + '\n\nRules:\n- Use pm.test() and pm.expect() (Chai assertions)\n'
    + '- Check: correct status code, response time < 2000ms\n'
    + '- Validate JSON response body structure\n'
    + '- Check Content-Type header\n'
    + '- Return ONLY JavaScript code, no markdown, no explanation';
}

function stripFences(text) {
  return text.trim()
    .replace(/^```(?:javascript|js)?\n?/i, '')
    .replace(/\n?```$/m, '')
    .trim();
}

async function callAI(prompt) {
  const errors = [];

  if (process.env.GROQ_API_KEY) {
    try {
      const resp = await axios.post(GROQ_URL, {
        model: 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 600,
        temperature: 0.2,
      }, {
        headers: { Authorization: 'Bearer ' + process.env.GROQ_API_KEY, 'Content-Type': 'application/json' },
        timeout: 20000,
      });
      return stripFences(resp.data.choices[0].message.content);
    } catch (e) { errors.push('Groq: ' + e.message); }
  }

  if (process.env.GEMINI_API_KEY) {
    try {
      const resp = await axios.post(GEMINI_URL + '?key=' + process.env.GEMINI_API_KEY, {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 600, temperature: 0.2 },
      }, { timeout: 20000 });
      return stripFences(resp.data.candidates[0].content.parts[0].text);
    } catch (e) { errors.push('Gemini: ' + e.message); }
  }

  throw new Error('No AI provider available: ' + errors.join('; '));
}

module.exports = { generateScripts };
