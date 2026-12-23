'use strict';
/*
 * OpenAPI 3.x / Swagger 2.0 document -> collection of requests with Postman scripts.
 * Pure code: no network, no AI. The document is untrusted:
 *  - text from it gets into generated scripts only through JSON.stringify (js()),
 *    never into comments or code as is;
 *  - $ref is resolved inside the document only; depth and node count are capped, so
 *    recursive or exploding schemas are cut instead of followed.
 */
const { randomUUID } = require('crypto');

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
const MAX_OPERATIONS = 500;
const SCHEMA_NODES = 400;
const SCHEMA_DEPTH = 8;
const MAX_NAME = 200;
const MAX_ALLOF = 200;          // parts merged into one schema
const CONVERT_MS = 4000;        // the conversion blocks the server: give up on absurd documents

class SpecError extends Error {}

/* ── Small helpers ── */
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => (isObj(o) && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
const list = v => (Array.isArray(v) ? v : []);
const text = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const js = v => JSON.stringify(v);
const entries = o => (isObj(o) ? Object.entries(o).filter(([k]) => k !== '__proto__') : []);

function isSpec(doc) {
  return isObj(doc) && (typeof doc.openapi === 'string' ? /^3\./.test(doc.openapi) : /^2(\.|$)/.test(String(doc.swagger || '')))
    && isObj(doc.paths);
}

function createResolver(doc) {
  const state = { externalRefs: 0 };
  const until = Date.now() + CONVERT_MS;
  let calls = 0;
  function deref(node) {
    if (++calls % 2048 === 0 && Date.now() > until) throw new SpecError('Цей Swagger занадто складний');
    for (let i = 0; i < 20 && isObj(node) && typeof node.$ref === 'string'; i++) {
      const ref = node.$ref;
      if (!ref.startsWith('#/')) { state.externalRefs++; return {}; }
      let target = doc;
      for (const raw of ref.slice(2).split('/')) {
        let key = raw;
        try { key = decodeURIComponent(raw); } catch { /* keep as is */ }
        key = key.replace(/~1/g, '/').replace(/~0/g, '~');
        target = Array.isArray(target) ? target[key] : own(target, key);
      }
      if (target === undefined) return {};
      node = target;
    }
    return isObj(node) && typeof node.$ref !== 'string' ? node : {};
  }
  return { deref, state };
}

/* ── allOf is merged into one object schema; returns a plain shallow schema ── */
function flatten(schema, deref, depth = 0, budget = { left: MAX_ALLOF }) {
  const s = deref(schema);
  if (!Array.isArray(s.allOf) || depth > SCHEMA_DEPTH) return s;
  const out = { ...s, properties: { ...(isObj(s.properties) ? s.properties : {}) }, required: list(s.required).slice() };
  delete out.allOf;
  for (const part of s.allOf) {
    if (--budget.left < 0) break;
    const p = flatten(part, deref, depth + 1, budget);
    for (const [k, v] of entries(p)) {
      if (k === 'properties') { for (const [pk, pv] of entries(v)) if (!(pk in out.properties)) out.properties[pk] = pv; }
      else if (k === 'required') out.required.push(...list(v));
      else if (!(k in out)) out[k] = v;
    }
  }
  if (!Object.keys(out.properties).length) delete out.properties;
  return out;
}

function typesOf(s) {
  const t = (Array.isArray(s.type) ? s.type : [s.type]).filter(x => typeof x === 'string');
  if (!t.length) {
    if (isObj(s.properties)) t.push('object');
    else if (s.items) t.push('array');
  }
  return t;
}

/* ── Response schema -> JSON Schema that Postman's pm.response.to.have.jsonSchema accepts ── */
function toJsonSchema(schema, deref) {
  let nodes = 0;
  const known = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
  const open = [];      // a schema inside itself is checked once, deeper copies only by type
  function walk(raw, depth) {
    const target = deref(raw);
    const repeated = open.includes(target);
    open.push(target);
    try { return build(raw, depth, repeated); } finally { open.pop(); }
  }
  function build(raw, depth, repeated) {
    if (++nodes > SCHEMA_NODES || depth > SCHEMA_DEPTH || !isObj(raw)) return {};
    const s = flatten(raw, deref);
    const out = {};
    const types = typesOf(s);
    if (types.some(t => !known.has(t))) return {};          // e.g. Swagger 2 "file"
    const nullable = s.nullable === true || s['x-nullable'] === true;
    if (nullable && types.length && !types.includes('null')) types.push('null');
    if (types.length) out.type = types.length === 1 ? types[0] : types;
    if (repeated) return out;

    if (Array.isArray(s.enum) && s.enum.length && s.enum.length <= 100 && s.enum.every(v => !isObj(v) && !Array.isArray(v))) {
      out.enum = nullable && !s.enum.includes(null) ? [...s.enum, null] : s.enum.slice();
    }
    const props = entries(s.properties);
    if (props.length) {
      out.properties = {};
      const hidden = new Set();
      for (const [k, v] of props) {
        if (nodes > SCHEMA_NODES) break;
        if (deref(v).writeOnly === true) { hidden.add(k); continue; }   // e.g. password: never returned
        out.properties[k] = walk(v, depth + 1);
      }
      const required = [...new Set(list(s.required))].filter(k => typeof k === 'string' && !hidden.has(k));
      if (required.length) out.required = required;
    }
    if (isObj(s.items)) out.items = walk(s.items, depth + 1);
    // oneOf is checked as anyOf: APIs often return data that fits two variants.
    const variants = Array.isArray(s.oneOf) ? s.oneOf : Array.isArray(s.anyOf) ? s.anyOf : null;
    if (variants && variants.length && variants.length <= 20) {
      const any = variants.map(v => walk(v, depth + 1));
      if (nullable) any.push({ type: 'null' });
      if (any.every(v => Object.keys(v).length)) out.anyOf = any;
    }
    return out;
  }
  return walk(schema, 0);
}

/* ── Example values for request bodies and parameters ── */
function firstExample(node, deref) {
  if (!isObj(node)) return undefined;
  if (node.example !== undefined) return node.example;
  if (Array.isArray(node.examples) && node.examples.length) return node.examples[0];     // 3.1 schema
  if (isObj(node.examples)) {
    const first = deref(Object.values(node.examples)[0]);
    if (first.value !== undefined) return first.value;
  }
  return node['x-example'];
}

function exampleOf(schema, deref) {
  let nodes = 0;
  const open = [];      // schemas being filled right now: pet -> owner -> pets -> pet must stop
  const repeats = raw => open.includes(deref(raw));
  function walk(raw, name, depth) {
    open.push(deref(raw));
    try { return value(raw, name, depth); } finally { open.pop(); }
  }
  function value(raw, name, depth) {
    if (++nodes > SCHEMA_NODES || depth > SCHEMA_DEPTH || !isObj(raw)) return null;
    const s = flatten(raw, deref);
    const given = firstExample(s, deref);
    if (given !== undefined) return given;
    if (s.default !== undefined) return s.default;
    if (s.const !== undefined) return s.const;
    if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
    const variants = Array.isArray(s.oneOf) ? s.oneOf : Array.isArray(s.anyOf) ? s.anyOf : null;
    const type = typesOf(s).find(t => t !== 'null');
    if (variants && variants.length && !isObj(s.properties)) return walk(variants[0], name, depth + 1);
    switch (type) {
      case 'object': {
        const out = {};
        for (const [k, v] of entries(s.properties)) {
          if (nodes > SCHEMA_NODES) break;
          if (deref(v).readOnly === true || repeats(v)) continue;       // set by the server / recursion
          out[k] = walk(v, k, depth + 1);
        }
        return out;
      }
      case 'array': return s.items && depth < SCHEMA_DEPTH - 1 && !repeats(s.items) ? [walk(s.items, name, depth + 1)] : [];
      case 'integer': case 'number': {
        const min = typeof s.minimum === 'number' ? s.minimum : typeof s.exclusiveMinimum === 'number' ? s.exclusiveMinimum + 1 : null;
        const max = typeof s.maximum === 'number' ? s.maximum : null;
        if (min !== null && min > 1) return min;
        return max !== null && max < 1 ? max : 1;
      }
      case 'boolean': return true;
      case 'string': return exampleString(s, name);
      default: return null;
    }
  }
  return walk(schema, '', 0);
}

/* {{$...}} are Postman's built-in variables: a new value on every run, so "create" can be repeated. */
function exampleString(s, name) {
  const n = String(name).toLowerCase();
  switch (s.format) {
    case 'email': return '{{$randomEmail}}';
    case 'uuid': return '{{$guid}}';
    case 'date-time': return '{{$isoTimestamp}}';
    case 'date': return new Date().toISOString().slice(0, 10);
    case 'time': return '12:00:00';
    case 'uri': case 'url': return 'https://example.com';
    case 'ipv4': return '192.0.2.1';
    case 'byte': return 'dGVzdA==';
    case 'binary': return '';
    default:
  }
  if (s.format === 'password' || /password|passwd/.test(n)) return 'Test-Passw0rd';
  if (/e-?mail/.test(n)) return '{{$randomEmail}}';
  if (/phone|mobile/.test(n)) return '+380501234567';
  if (/(^|_)url$|link|website/.test(n)) return 'https://example.com';
  let v = /name|title/.test(n) ? 'Test ' + n.replace(/[^a-z0-9]+/g, ' ').trim() : 'test';
  if (typeof s.minLength === 'number' && s.minLength <= 1000) v = v.padEnd(s.minLength, 'x');
  if (typeof s.maxLength === 'number' && s.maxLength >= 0) v = v.slice(0, s.maxLength);
  return v;
}

const asText = v => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/* ── Variables ── */
const varName = s => String(s).replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'value';

function singular(w) {
  if (/ies$/i.test(w)) return w.slice(0, -3) + 'y';
  if (/(ss|us|is)$/i.test(w)) return w;
  if (/(xes|ches|shes|sses)$/i.test(w)) return w.slice(0, -2);
  return w.replace(/s$/i, '');
}

/* "/users/{id}" -> userId, so that {id} of different resources do not share one variable. */
function pathVar(raw, segments, index) {
  if (/^(id|_id|pk|uuid|guid|slug|key|name|code)$/i.test(raw)) {
    const prev = segments.slice(0, index).reverse().find(s => s && !s.includes('{'));
    const clean = raw.replace(/^_/, '');
    if (prev) {
      const words = singular(prev).split(/[^A-Za-z0-9]+/).filter(Boolean);
      const base = words.map((w, i) => (i ? w[0].toUpperCase() + w.slice(1) : w)).join('');
      if (base) return varName(base + clean[0].toUpperCase() + clean.slice(1));
    }
  }
  return varName(raw);
}

/* ── Base address ── */
function baseUrlOf(doc, specUrl) {
  let base = '';
  if (doc.swagger) {
    const schemes = list(doc.schemes);
    const from = specUrl ? new URL(specUrl) : null;
    const host = typeof doc.host === 'string' && doc.host ? doc.host : from ? from.host : '';
    const scheme = schemes.includes('https') ? 'https' : schemes.includes('http') ? 'http' : from ? from.protocol.replace(':', '') : 'https';
    base = host ? scheme + '://' + host + (typeof doc.basePath === 'string' ? doc.basePath : '') : '';
  } else {
    const server = list(doc.servers).find(s => isObj(s) && typeof s.url === 'string');
    base = server ? server.url.replace(/\{([^}]+)\}/g, (m, k) => asText(own(own(server.variables, k), 'default')) || m) : '/';
    if (specUrl) { try { base = new URL(base, specUrl).href; } catch { /* template left as is */ } }
    else if (!/^https?:/i.test(base)) base = '';
  }
  return base.replace(/\/+$/, '').slice(0, 500);
}

/* ── Security scheme -> Postman auth with variables (secrets are never put into the collection) ── */
function authOf(requirements, schemes, deref) {
  const usable = list(requirements).filter(isObj);
  if (!usable.length || usable.some(r => !Object.keys(r).length)) return { type: 'noauth' };
  for (const req of usable) {
    for (const name of Object.keys(req)) {
      const s = deref(own(schemes, name));
      const kv = (key, value) => ({ key, value, type: 'string' });
      const bearer = { type: 'bearer', bearer: [kv('token', '{{token}}')] };
      const scheme = String(s.scheme || '').toLowerCase();
      if (s.type === 'oauth2' || s.type === 'openIdConnect' || (s.type === 'http' && scheme === 'bearer')) return bearer;
      if (s.type === 'basic' || (s.type === 'http' && scheme === 'basic')) {
        return { type: 'basic', basic: [kv('username', '{{username}}'), kv('password', '{{password}}')] };
      }
      if (s.type === 'apiKey' && typeof s.name === 'string' && ['header', 'query'].includes(s.in)) {
        if (/^authorization$/i.test(s.name) && /bearer|jwt/i.test(name + ' ' + (s.description || ''))) return bearer;
        return { type: 'apikey', apikey: [kv('key', s.name.slice(0, 200)), kv('value', '{{apiKey}}'), kv('in', s.in)] };
      }
    }
  }
  return { type: 'noauth' };
}
const AUTH_VARS = { bearer: ['token'], basic: ['username', 'password'], apikey: ['apiKey'], noauth: [] };

/* ── Request parts ── */
function paramSchema(p) { return isObj(p.schema) ? p.schema : isObj(p.content) ? own(Object.values(p.content)[0], 'schema') || {} : p; }
function paramExample(p, deref) {
  const given = firstExample(p, deref);
  if (given !== undefined) return given;
  const s = flatten(paramSchema(p), deref);
  return exampleOf({ ...s, example: s.example }, deref);
}
const paramText = v => (Array.isArray(v) ? v.map(asText).join(',') : asText(v));

function pickMedia(content) {
  const types = Object.keys(isObj(content) ? content : {});
  return types.find(t => /^application\/json/i.test(t)) || types.find(t => /[/+]json/i.test(t))
    || types.find(t => /x-www-form-urlencoded/i.test(t)) || types.find(t => /multipart\/form-data/i.test(t)) || types[0];
}

function formFields(schema, deref) {
  const s = flatten(schema, deref);
  const example = exampleOf(schema, deref);
  return entries(s.properties).filter(([, v]) => deref(v).readOnly !== true).map(([key, v]) => {
    const p = flatten(v, deref);
    const item = flatten(p.items || {}, deref);
    const isFile = p.format === 'binary' || p.type === 'file' || item.format === 'binary';
    return isFile ? { key, type: 'file', src: [] } : { key, value: paramText(isObj(example) ? example[key] : ''), type: 'text' };
  });
}

function bodyOf(op, params, doc, deref) {
  let type; let schema; let given;
  if (doc.swagger) {
    const inBody = params.find(p => p.in === 'body');
    const form = params.filter(p => p.in === 'formData');
    const consumes = list(op.consumes).length ? op.consumes : list(doc.consumes);
    if (inBody) {
      schema = inBody.schema || {};
      given = firstExample(inBody, deref);
      type = consumes.find(t => /json/i.test(t)) || (consumes.length ? String(consumes[0]) : 'application/json');
    } else if (form.length) {
      const multipart = form.some(p => p.type === 'file') || consumes.some(t => /multipart/i.test(t));
      const fields = form.map(p => (p.type === 'file' ? { key: String(p.name), type: 'file', src: [] }
        : { key: String(p.name), value: paramText(paramExample(p, deref)), type: 'text' }));
      return multipart ? { mode: 'formdata', formdata: fields } : { mode: 'urlencoded', urlencoded: fields, type: 'application/x-www-form-urlencoded' };
    } else return null;
  } else {
    const rb = deref(op.requestBody);
    type = pickMedia(rb.content);
    if (!type) return null;
    const media = deref(rb.content[type]);
    schema = media.schema || {};
    given = firstExample(media, deref);
  }
  if (/x-www-form-urlencoded/i.test(type)) return { mode: 'urlencoded', urlencoded: formFields(schema, deref).map(f => ({ ...f, type: 'text', value: f.value || '' })), type };
  if (/multipart\/form-data/i.test(type)) return { mode: 'formdata', formdata: formFields(schema, deref) };
  const value = given !== undefined ? given : exampleOf(schema, deref);
  const isJson = /json/i.test(type);
  let raw = isJson ? JSON.stringify(value, null, 2) : typeof value === 'string' ? value : '';
  if (raw.length > 15000) raw = isJson ? '{}' : '';
  return { mode: 'raw', raw, type: String(type).slice(0, 200), options: isJson ? { raw: { language: 'json' } } : undefined };
}

/* ── Documented success answer: { codes, schema, json } ── */
function successOf(op, doc, deref) {
  const responses = entries(op.responses);
  const ok = responses.filter(([c]) => /^2\d\d$/.test(c));
  const chosen = ok[0] || responses.find(([c]) => /^2xx$/i.test(c)) || responses.find(([c]) => c === 'default');
  const out = { codes: ok.map(([c]) => Number(c)), schema: null, json: false };
  const withBody = ok.filter(([c]) => c !== '204');
  // With several documented success codes the shape may differ: check it only for the first one.
  const [code, raw] = withBody[0] || chosen || [];
  if (!raw) return out;
  const r = deref(raw);
  if (doc.swagger) {
    const produces = list(op.produces).length ? op.produces : list(doc.produces);
    if (r.schema && (!produces.length || produces.some(t => /json/i.test(t)))) { out.json = true; out.schema = r.schema; }
  } else {
    const type = Object.keys(isObj(r.content) ? r.content : {}).find(t => /[/+]json/i.test(t));
    // Several media types: the server decides, but we ask for JSON with the Accept header.
    if (type) { out.json = true; out.schema = deref(r.content[type]).schema || null; }
  }
  out.schemaCode = /^2\d\d$/.test(code) ? Number(code) : null;
  return out;
}

/* Where the id / token sits in the answer: ["id"] or ["data","id"]; null if not documented. */
function findField(schema, names, deref) {
  if (!schema) return null;
  const top = flatten(schema, deref);
  const pick = s => names.find(n => own(s.properties, n) !== undefined);
  const direct = pick(top);
  if (direct) return [direct];
  for (const wrap of ['data', 'result', 'item', 'response', 'payload']) {
    const inner = own(top.properties, wrap);
    if (!inner) continue;
    const f = pick(flatten(inner, deref));
    if (f) return [wrap, f];
  }
  return null;
}

/* ── Scripts ── */
function preRequestScript(pathVars, authVars) {
  const lines = [];
  if (pathVars.length) {
    lines.push(
      '// Without these values the request would go to a wrong address',
      `const missing = ${js(pathVars)}.filter(name => !pm.variables.get(name));`,
      'if (missing.length) {',
      '  console.warn("Request skipped, set collection variables: " + missing.join(", "));',
      '  if (pm.execution && pm.execution.skipRequest) pm.execution.skipRequest();',
      '  else throw new Error("Set collection variables: " + missing.join(", "));',
      '}');
  }
  if (authVars.length) {
    lines.push(
      `if (${js(authVars)}.some(name => !pm.variables.get(name))) {`,
      `  console.warn(${js('Authorization is required: set collection variables ' + authVars.join(', '))});`,
      '}');
  }
  return lines.join('\n');
}

function testScript({ success, method, saveTo, tokenPath, schemaLimit, deref }) {
  const codes = success.codes;
  const lines = [
    `const okCodes = ${js(codes.length ? codes : [200, 201, 202, 204])};`,
    'const ok = okCodes.includes(pm.response.code);',
    '',
    'pm.test("Status code is " + okCodes.join(" or "), function () {',
    '  pm.expect(pm.response.code).to.be.oneOf(okCodes);',
    '});',
    'pm.test("Response time is below 2000 ms", function () {',
    '  pm.expect(pm.response.responseTime).to.be.below(2000);',
    '});',
  ];
  if (!success.json || method === 'head') return lines.join('\n');

  const when = success.schemaCode && codes.length > 1 ? `pm.response.code === ${success.schemaCode}` : 'ok && pm.response.code !== 204';
  lines.push('', '// The rest makes sense only for a successful answer', `if (${when}) {`,
    '  pm.test("Response is JSON", function () {',
    '    pm.expect(pm.response.headers.get("Content-Type") || "").to.include("json");',
    '    pm.response.json();',
    '  });');
  if (success.schema) {
    const schema = toJsonSchema(success.schema, deref);
    let code = JSON.stringify(schema, null, 2);
    if (code.length > schemaLimit) code = JSON.stringify(schema);
    if (code.length > schemaLimit) {
      // Too big to repeat in every request: keep the top level only.
      const top = { type: schema.type, required: schema.required };
      code = JSON.stringify(top);
      if (code.length > schemaLimit) code = JSON.stringify({ type: schema.type });
    }
    if (code !== '{}') {
      lines.push('  pm.test("Response matches the documented schema", function () {',
        '    pm.response.to.have.jsonSchema(' + code.replace(/\n/g, '\n    ') + ');',
        '  });');
    }
  }
  const save = (path, name, label) => {
    lines.push('', '  // ' + label,
      '  try {',
      `    const value = ${js(path)}.reduce((o, key) => (o == null ? o : o[key]), pm.response.json());`,
      `    if (value !== undefined && value !== null) pm.collectionVariables.set(${js(name)}, String(value));`,
      '  } catch (e) { /* not JSON: reported by the test above */ }');
  };
  if (saveTo) save(saveTo.path, saveTo.name, 'Remember the new id for the next requests');
  if (tokenPath) save(tokenPath, 'token', 'Remember the token for the requests that need authorization');
  lines.push('}');
  return lines.join('\n');
}

/* ── Main ── */
const ORDER = { post: 1, get: 2, head: 2, options: 2, put: 3, patch: 3, delete: 9 };   // create, read, change, delete

function convert(doc, { specUrl = '', limits = {} } = {}) {
  if (!isSpec(doc)) throw new SpecError('Це не Swagger 2.0 і не OpenAPI 3.x');
  const { deref, state } = createResolver(doc);
  const notes = [];
  const schemes = doc.swagger ? doc.securityDefinitions : own(doc.components, 'securitySchemes');

  const ops = [];
  let total = 0;
  for (const [path, rawItem] of entries(doc.paths)) {
    if (!path.startsWith('/')) continue;
    const item = deref(rawItem);
    for (const method of METHODS) {
      const op = own(item, method);
      if (!isObj(op)) continue;
      total++;
      if (ops.length < MAX_OPERATIONS) ops.push({ path, method, op, shared: list(item.parameters) });
    }
  }
  if (!ops.length) throw new SpecError('У цьому Swagger немає жодного запиту');
  if (total > ops.length) notes.push(`У Swagger ${total} запитів, узято перші ${ops.length}.`);

  // Variables of every path, and which of them are used by requests that change data.
  for (const o of ops) {
    const segments = o.path.split('/');
    o.vars = [];
    o.url = segments.map((seg, i) => seg.replace(/\{([^{}]+)\}/g, (m, raw) => {
      const name = pathVar(raw, segments, i);
      o.vars.push({ raw, name });
      return '{{' + name + '}}';
    })).join('/').slice(0, 2000);
  }
  // "/pets" -> variable of "/pets/{petId}", filled by POST /pets.
  const childVar = new Map();
  for (const o of ops) {
    const m = o.path.match(/^(.*)\/\{[^{}]+\}\/?$/);
    if (m && o.vars.length) childVar.set(m[1] || '/', o.vars[o.vars.length - 1]);
  }

  const usedAuth = new Map();
  const vars = new Map();
  const schemaLimit = Math.max(600, Math.min(8000, Math.floor(1500000 / ops.length)));
  const nameMax = limits.name || MAX_NAME;

  const requests = ops.map(({ path, method, op, shared, vars: pathVars, url }, index) => {
    // Operation parameters override the shared ones with the same name and place.
    const byKey = new Map();
    for (const raw of [...shared, ...list(op.parameters)]) {
      const p = deref(raw);
      if (typeof p.name === 'string') byKey.set(p.in + ':' + p.name, p);
    }
    const params = [...byKey.values()];

    const auth = authOf(op.security !== undefined ? op.security : doc.security, schemes, deref);
    usedAuth.set(js(auth), { auth, count: (usedAuth.get(js(auth))?.count || 0) + 1 });
    for (const v of AUTH_VARS[auth.type]) vars.set(v, '');
    for (const v of pathVars) {
      // Defaults come only from the document's own examples; a made-up id could hit real data.
      const p = params.find(x => x.in === 'path' && x.name === v.raw);
      const given = p ? firstExample(p, deref) ?? firstExample(flatten(paramSchema(p), deref), deref) : undefined;
      v.example = given === undefined ? '' : paramText(given).slice(0, 200);
      v.unsafe = ['put', 'patch', 'delete', 'post'].includes(method);
    }

    const query = params.filter(p => p.in === 'query').map(p => ({
      key: p.name.slice(0, 200), value: paramText(paramExample(p, deref)).slice(0, 1000), ...(p.required === true ? {} : { disabled: true }),
    }));
    const success = successOf(op, doc, deref);
    const header = [];
    if (success.json) header.push({ key: 'Accept', value: 'application/json' });
    for (const p of params) {
      if (p.in !== 'header' || /^(accept|content-type|authorization)$/i.test(p.name)) continue;
      header.push({ key: p.name.slice(0, 200), value: paramText(paramExample(p, deref)).slice(0, 1000), ...(p.required === true ? {} : { disabled: true }) });
    }
    const body = ['get', 'head'].includes(method) ? null : bodyOf(op, params, doc, deref);
    if (body && body.type) { header.push({ key: 'Content-Type', value: body.type }); delete body.type; }

    const child = method === 'post' ? childVar.get(path.replace(/\/$/, '') || '/') : null;
    const idPath = child && findField(success.schema, [child.raw, child.name, 'id', '_id', 'uuid'], deref);
    const saveTo = child ? { name: child.name, path: idPath || ['id'] } : null;
    const isLogin = method === 'post' && /(log-?in|sign-?in|token|auth|session)/i.test(path);
    const tokenPath = isLogin ? findField(success.schema, ['access_token', 'accessToken', 'token', 'jwt', 'id_token', 'idToken'], deref) : null;

    const uniqueVars = [...new Set(pathVars.map(v => v.name))];
    const active = query.filter(q => !q.disabled);
    const shownUrl = '{{baseUrl}}' + url + (active.length ? '?' + active.map(q => q.key + '=' + q.value).join('&') : '');
    const shownBody = !body ? '' : body.mode === 'raw' ? body.raw
      : body[body.mode].map(f => f.key + '=' + (f.type === 'file' ? '<file>' : f.value)).join('\n');
    const input = [method.toUpperCase() + ' ' + shownUrl,
      ...header.filter(h => !h.disabled).map(h => h.key + ': ' + h.value.replace(/[\r\n]+/g, ' ')),
      ...(shownBody ? ['', shownBody] : [])].join('\n');

    return {
      id: randomUUID(),
      name: (text(op.summary, nameMax) || text(op.operationId, nameMax) || method.toUpperCase() + ' ' + path).slice(0, nameMax),
      folder: text(list(op.tags).find(t => typeof t === 'string'), nameMax) || 'Інше',
      input: input.slice(0, limits.input || 20000),
      description: typeof op.description === 'string' ? op.description.slice(0, 2000) : '',
      prerequest: preRequestScript(uniqueVars, AUTH_VARS[auth.type]),
      script: testScript({ success, method, saveTo, tokenPath, schemaLimit, deref }),
      request: { method: method.toUpperCase(), path: url, query, header, body, auth },
      sort: { login: tokenPath ? 0 : 1, order: ORDER[method] + (method === 'post' && pathVars.length ? 1.5 : 0), index },
      pathVars,
    };
  });

  // An example id from the document is used as a default only if no request can change data with it.
  const unsafe = new Set(requests.flatMap(r => r.pathVars.filter(v => v.unsafe).map(v => v.name)));
  for (const r of requests) {
    for (const v of r.pathVars) if (!vars.get(v.name)) vars.set(v.name, unsafe.has(v.name) ? '' : v.example);
  }

  // Folders in the document's order (login first), inside: create, read, change, delete.
  const folders = [...new Set(requests.map(r => r.folder))];
  const folderRank = new Map(folders.map((f, i) => [f, requests.some(r => r.folder === f && !r.sort.login) ? i - folders.length : i]));
  requests.sort((a, b) => folderRank.get(a.folder) - folderRank.get(b.folder)
    || a.sort.login - b.sort.login || a.sort.order - b.sort.order || a.sort.index - b.sort.index);

  // The most common authorization goes to the collection, requests keep only exceptions.
  const main = [...usedAuth.values()].filter(x => x.auth.type !== 'noauth').sort((a, b) => b.count - a.count)[0];
  const auth = main ? main.auth : { type: 'noauth' };
  for (const r of requests) {
    if (js(r.request.auth) === js(auth)) delete r.request.auth;
    delete r.sort; delete r.pathVars;
  }

  const baseUrl = baseUrlOf(doc, specUrl);
  if (!baseUrl) notes.push('У Swagger немає адреси API: впиши її в Postman у змінну baseUrl.');
  if (state.externalRefs) notes.push('Частина схем лежить в інших файлах, для них перевіряються лише код відповіді, час і формат.');
  const authVars = [...new Set([...usedAuth.values()].flatMap(x => AUTH_VARS[x.auth.type]))];
  if (authVars.length) notes.push('Частина запитів потребує авторизації: впиши в Postman змінні ' + authVars.join(', ') + '.');

  return {
    name: text(own(doc.info, 'title'), nameMax) || 'Swagger API',
    variables: [{ key: 'baseUrl', value: baseUrl }, ...[...vars].map(([key, value]) => ({ key, value }))],
    auth,
    requests,
    notes,
  };
}

/* ── Stored request -> Postman item ── */
function toPostmanUrl({ path, query }) {
  const q = list(query);
  const active = q.filter(x => !x.disabled);
  return {
    raw: '{{baseUrl}}' + path + (active.length ? '?' + active.map(x => x.key + '=' + x.value).join('&') : ''),
    host: ['{{baseUrl}}'],
    path: path.split('/').slice(1),
    ...(q.length ? { query: q } : {}),
  };
}

function toPostmanItem(r) {
  const { method, header, body, auth } = r.request;
  const event = [];
  const add = (listen, code) => { if (code) event.push({ listen, script: { type: 'text/javascript', exec: code.split('\n') } }); };
  add('prerequest', r.prerequest);
  add('test', r.script);
  return {
    id: r.id, name: r.name,
    request: {
      method, header, url: toPostmanUrl(r.request),
      ...(body ? { body } : {}), ...(auth ? { auth } : {}), ...(r.description ? { description: r.description } : {}),
    },
    event,
  };
}

module.exports = { convert, isSpec, toPostmanItem, SpecError };
