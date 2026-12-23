'use strict';
/*
 * Finds the Swagger / OpenAPI document behind a link typed by a user.
 * The link may be the document itself (JSON or YAML) or a documentation page
 * (Swagger UI, springdoc, NestJS, FastAPI, Redoc, Scalar): then its address is
 * looked up in the page and at the usual places.
 * The token is sent only to the site of the link, never stored and never logged.
 */
const yaml = require('js-yaml');
const { fetchPublic, FetchError, sameSite } = require('./safe-fetch');
const { convert, isSpec, SpecError } = require('./openapi');

const TOTAL_MS = 45000;
const EACH_MS = 20000;
const MAX_GUESSES = 24;
const MAX_YAML = 4 * 1024 * 1024;     // parsing YAML is slow and blocks the server
const MAX_PAGE = 1024 * 1024;         // how much of a page is searched for addresses

/* "abc" -> Bearer abc; "Basic ..." / "Bearer ..." as is; "X-Api-Key: abc" -> that header. */
function tokenHeaders(token) {
  const t = String(token || '').trim();
  if (!t) return {};
  if (/[^\x20-\x7e]/.test(t)) throw new SpecError('У токені є недопустимі символи або перенос рядка');
  const named = t.match(/^([A-Za-z][A-Za-z0-9-]{1,60}):\s*(\S.*)$/);
  if (named) {
    if (/^(host|content-length|transfer-encoding|connection|upgrade|expect|te|trailer)$/i.test(named[1])) {
      throw new SpecError('Такий заголовок не можна використати як токен');
    }
    return { [named[1]]: named[2] };
  }
  return { Authorization: /^(bearer|basic|token|apikey)\s+\S/i.test(t) ? t : 'Bearer ' + t };
}

function normalizeLink(link) {
  let s = String(link || '').trim();
  if (!s) throw new SpecError('Встав посилання на Swagger');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
  let url;
  try { url = new URL(s); } catch { throw new SpecError('Це не схоже на посилання'); }
  if (!/^https?:$/.test(url.protocol)) throw new SpecError('Підтримуються лише посилання http і https');
  if (url.username || url.password) throw new SpecError('Прибери логін і пароль з посилання: для доступу є поле «Токен»');
  url.hash = '';
  const gh = url.hostname === 'github.com' && url.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
  if (gh) return new URL(`https://raw.githubusercontent.com/${gh[1]}/${gh[2]}/${gh[3]}`);
  return url;
}

/* YAML aliases can describe a huge or endless tree in a few lines: count it fully expanded. */
function isReasonable(doc) {
  let left = 3000000;
  const walk = (v, depth) => {
    if (--left < 0 || depth > 200) return false;
    if (!v || typeof v !== 'object') return true;
    for (const x of Object.values(v)) if (!walk(x, depth + 1)) return false;
    return true;
  };
  return walk(doc, 0);
}
function accept(doc) {
  if (!isSpec(doc)) return null;
  if (!isReasonable(doc)) throw new SpecError('Цей Swagger занадто великий або пошкоджений');
  return doc;
}

/* Text -> document, or null if it is something else. */
function parseSpec(content) {
  const t = content.trimStart();
  if (t.startsWith('{')) {
    let d;
    try { d = JSON.parse(t); } catch { /* maybe YAML in flow style */ }
    if (d) return accept(d);
  }
  if (t.startsWith('<') || t.length > MAX_YAML || !/^[ \t{]*["']?(openapi|swagger)["']?[ \t]*:/m.test(t)) return null;
  let d;
  try { d = yaml.load(t, { schema: yaml.CORE_SCHEMA, json: true }); }    // plain data only, dates stay strings
  catch { return null; }
  return accept(d);
}

/* The JSON object that starts at text[from] === "{" (NestJS keeps the document inside a script). */
function jsonObjectAt(content, from) {
  let depth = 0;
  let inString = false;
  for (let i = from; i < content.length; i++) {
    const c = content[i];
    if (inString) { if (c === '\\') i++; else if (c === '"') inString = false; continue; }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(content.slice(from, i + 1)); } catch { return null; }
    }
  }
  return null;
}
function inlineSpec(content) {
  const re = /["']?(?:swaggerDoc|spec)["']?\s*:\s*\{/g;
  for (let m, n = 0; (m = re.exec(content)) && n < 5; n++) {
    const d = jsonObjectAt(content, m.index + m[0].length - 1);
    if (isSpec(d)) return accept(d);
  }
  return null;
}

/* Addresses of documents mentioned in a page or in its settings script. */
function linksIn(page, base) {
  const content = page.slice(0, MAX_PAGE);
  const configs = [];
  const specs = [];
  const listed = [];
  const add = (to, raw) => {
    const s = raw.replace(/\\\//g, '/').replace(/&amp;/g, '&').trim();
    if (!s || /[<>{}\s]|\$\{/.test(s)) return;
    try {
      const u = new URL(s, base);
      u.hash = '';
      // The sample address that Swagger UI ships with, left in many settings files.
      if (/(^|\.)swagger\.io$/.test(u.hostname) && !/(^|\.)swagger\.io$/.test(base.hostname)) return;
      if (/^https?:$/.test(u.protocol)) to.push(u);
    } catch { /* not an address */ }
  };
  for (const m of content.matchAll(/["']?configUrl["']?\s*:\s*["'`]([^"'`]{1,500})["'`]/g)) add(configs, m[1]);
  for (const m of content.matchAll(/["']?\burl["']?\s*:\s*["'`]([^"'`]{1,500})["'`]/g)) add(specs, m[1]);
  for (const m of content.matchAll(/\b(?:spec-url|data-url)\s*=\s*["']([^"']{1,500})["']/gi)) add(specs, m[1]);
  for (const m of content.matchAll(/Redoc\.init\(\s*["'`]([^"'`]{1,500})["'`]/g)) add(specs, m[1]);
  const several = content.match(/["']?urls["']?\s*:\s*\[([^\]]{1,20000})\]/);
  if (several) for (const m of several[1].matchAll(/["']?\burl["']?\s*:\s*["'`]([^"'`]{1,500})["'`]/g)) add(listed, m[1]);
  // Anything else that looks like a document: fetch("/spec.json"), const definitionUrl = "...", lists in text.
  for (const m of content.matchAll(/(?:https?:\/\/|\.{0,2}\/)[^\s"'`,;=<>(){}|]{1,300}?(?:\.json|\.ya?ml|\/api-docs)(?=["'`,;\s<)&]|$)/gi)) {
    if (!/manifest|package|tsconfig|locale|i18n/i.test(m[0])) add(specs, m[0]);
  }
  return { configs, specs, listed: listed.map(u => u.href) };
}
function settingsScripts(html, base) {
  const out = [];
  for (const m of html.slice(0, MAX_PAGE).matchAll(/<script[^>]{1,300}?src\s*=\s*["']([^"']{1,500})["']/gi)) {
    if (!/init|swagger|config|index|docs/i.test(m[1]) || /bundle|preset|standalone|jquery/i.test(m[1])) continue;
    try { const u = new URL(m[1], base); if (sameSite(base, u)) out.push(u); } catch { /* skip */ }
  }
  return out.slice(0, 3);
}

function usualPlaces(url) {
  const out = [];
  const path = url.pathname.replace(/\/(index\.html?)?$/i, '');
  const add = p => { const u = new URL(url.origin); u.pathname = p; out.push(u); };
  if (path) { add(path + '-json'); add(path + '.json'); }                     // NestJS
  const dirs = [];
  for (let p = path; ; p = p.slice(0, p.lastIndexOf('/'))) { dirs.push(p); if (!p) break; }
  const pick = dirs.length > 3 ? [...dirs.slice(0, 2), ''] : dirs;
  for (const name of ['/openapi.json', '/swagger.json', '/v3/api-docs', '/swagger/v1/swagger.json',
    '/v2/api-docs', '/api-docs', '/doc.json', '/openapi.yaml', '/swagger.yaml', '/api-json']) {
    for (const d of pick) add(d + name);
  }
  return out;
}

async function findSpec(link, token) {
  const start = normalizeLink(link);
  const headers = tokenHeaders(token);
  const end = Date.now() + TOTAL_MS;
  const seen = new Set();
  let denied = 0;       // 401 / 403 met on the way
  const get = async u => {
    seen.add(u.href);
    const r = await fetchPublic(u.href, {
      secretHeaders: sameSite(start, u) || start.origin === u.origin ? headers : {},
      deadline: Math.min(end, Date.now() + EACH_MS),
    });
    if (r.status === 401 || r.status === 403) denied = r.status;
    return r;
  };
  // Guesses may fail quietly; they run a few at a time and the first match in order wins.
  const tryAll = async urls => {
    const fresh = [];
    for (const u of urls) if (!seen.has(u.href)) { seen.add(u.href); fresh.push(u); }
    for (let i = 0; i < Math.min(fresh.length, MAX_GUESSES); i += 6) {
      if (Date.now() > end) return null;
      const found = await Promise.all(fresh.slice(i, i + 6).map(async u => {
        try {
          const r = await get(u);
          const doc = r.status === 200 && parseSpec(r.text);
          return doc ? { doc, url: r.url } : null;
        } catch { return null; }
      }));
      const hit = found.find(Boolean);
      if (hit) return hit;
    }
    return null;
  };

  const first = await get(start);       // its error is the user's answer
  if (first.status === 200) {
    const doc = parseSpec(first.text);
    if (doc) return { doc, url: first.url };
    const begin = first.text.slice(0, 2000).trimStart();
    if (!begin.startsWith('<') && /(^|[{,\n])[ \t\r\n]{0,20}["']?(openapi|swagger)["']?[ \t]*:/.test(begin)) {
      throw new SpecError('Файл Swagger знайшов, але прочитати не можу: пошкоджений, завеликий або версія не 2.0 / 3.x');
    }

    const pages = [{ text: first.text, url: first.url }];
    for (const s of settingsScripts(first.text, first.url)) {
      try { const r = await get(s); if (r.status === 200) pages.push({ text: r.text, url: r.url }); } catch { /* skip */ }
    }
    for (const p of pages) { const d = inlineSpec(p.text); if (d) return { doc: d, url: first.url }; }

    const configs = []; const specs = [];
    const listed = [];       // several documents offered by one page: "urls: [{ url, name }, ...]"
    const asked = start.searchParams.get('url');          // Swagger UI: ?url=...
    if (asked) { try { specs.push(new URL(asked, first.url)); } catch { /* skip */ } }
    for (const p of pages) {
      // Addresses in settings scripts are relative to the page, not to the script.
      const l = linksIn(p.text, first.url);
      configs.push(...l.configs); specs.push(...l.specs); listed.push(...l.listed);
    }
    for (const c of configs.slice(0, 2)) {
      try { const r = await get(c); if (r.status === 200) { const l = linksIn(r.text, r.url); specs.unshift(...l.specs); listed.push(...l.listed); } } catch { /* skip */ }
    }
    // The page's own site first: documentation often mentions other APIs too.
    const local = u => u.hostname === first.url.hostname;
    const all = [...new Map(specs.map(u => [u.href, u])).values()];
    const named = [...all.filter(local), ...all.filter(u => !local(u))];
    const hit = await tryAll(named);
    if (hit) return { ...hit, others: listed.filter(h => h !== hit.url.href) };
  } else if (first.status === 401 || first.status === 403) {
    throw new SpecError(token
      ? `Сайт не прийняв токен (відповідь ${first.status}). Перевір його. Якщо токен іде в іншому заголовку, впиши так: X-Api-Key: значення`
      : `Swagger закритий (відповідь ${first.status}). Додай токен.`);
  } else if (first.status >= 500) {
    throw new SpecError(`Сайт зараз не працює (відповідь ${first.status})`);
  }

  const hit = await tryAll(usualPlaces(first.url));
  if (hit) return hit;
  if (denied) {
    throw new SpecError(token ? `Сторінка відкрилась, але Swagger не прийняв токен (відповідь ${denied}).`
      : `Сторінка відкрилась, але сам Swagger закритий (відповідь ${denied}). Додай токен.`);
  }
  throw new SpecError(first.status === 200
    ? 'За цим посиланням Swagger не знайшов. Встав пряме посилання на файл, наприклад …/swagger.json або …/openapi.json'
    : `За цим посиланням нічого немає (відповідь ${first.status}), і поруч Swagger теж не знайшов`);
}

/* Link + optional token -> { name, variables, auth, requests, notes, host }. */
async function importSwagger(link, token, limits) {
  const { doc, url, others = [] } = await findSpec(link, token);
  const result = convert(doc, { specUrl: url.href, limits });
  if (others.length) {
    result.notes.unshift('На сторінці кілька Swagger-файлів, узято перший. Інші: '
      + others.slice(0, 5).map(h => h.slice(0, 200)).join(' , '));
  }
  return { ...result, host: url.host };
}

module.exports = { importSwagger, FetchError, SpecError, parseSpec, tokenHeaders, normalizeLink };
