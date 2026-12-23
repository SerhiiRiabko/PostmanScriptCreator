'use strict';
/*
 * Collections store: data/collections.json = { collections: [ { id, owner, name, createdAt, requests } ] }.
 *  - Every collection belongs to one login (owner). Callers only ever see their own.
 *  - Migration (automatic, idempotent, runs on every load): collections saved before
 *    owners existed get owner = LEGACY_COLLECTIONS_OWNER and the file is rewritten once.
 *    Without that setting they stay ownerless, which means visible to nobody (a warning
 *    is logged once per process). They are never shown to everyone.
 */
const fs   = require('fs');
const path = require('path');

const DATA_FILE = path.join(__dirname, '..', 'data', 'collections.json');
let warnedOwnerless = false;

function legacyOwner() {
  const o = String(process.env.LEGACY_COLLECTIONS_OWNER || '').trim();
  return o && o.length <= 254 ? o : '';
}

function hasOwner(c) { return typeof c.owner === 'string' && c.owner !== ''; }

function readFile() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (d && Array.isArray(d.collections)) return d;
    }
  } catch (e) { console.error('[data] cannot read collections:', e.message); }
  return { collections: [] };
}

function saveData(d) {
  const dir = path.dirname(DATA_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = DATA_FILE + '.tmp';            // write-then-rename: no half-written file on crash
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, DATA_FILE);
}

/* Gives ownerless collections to LEGACY_COLLECTIONS_OWNER. Returns how many were assigned. */
function migrate(d) {
  const ownerless = d.collections.filter(c => c && typeof c === 'object' && !hasOwner(c));
  if (!ownerless.length) return 0;
  const owner = legacyOwner();
  if (!owner) {
    if (!warnedOwnerless) {
      warnedOwnerless = true;
      console.warn('[data] %d collection(s) have no owner and are hidden from everyone. '
        + 'Set LEGACY_COLLECTIONS_OWNER=<login> in .env to give them to that user.', ownerless.length);
    }
    return 0;
  }
  for (const c of ownerless) c.owner = owner;
  saveData(d);
  console.log('[data] assigned %d ownerless collection(s) to "%s" (LEGACY_COLLECTIONS_OWNER)', ownerless.length, owner);
  return ownerless.length;
}

function loadData() {
  const d = readFile();
  migrate(d);
  return d;
}

/* The caller's collections, in stored order. */
function ownedBy(d, login) {
  return d.collections.filter(c => hasOwner(c) && c.owner === login);
}

/* One collection of this owner, or null: someone else's id looks exactly like a missing one. */
function findOwned(d, login, id) {
  return d.collections.find(c => c.id === id && hasOwner(c) && c.owner === login) || null;
}

/* { login: count } for the admin table. */
function countByOwner() {
  const out = Object.create(null);
  for (const c of loadData().collections) if (hasOwner(c)) out[c.owner] = (out[c.owner] || 0) + 1;
  return out;
}

/* Removes all collections of a login (CLI "del"). Returns how many were removed. */
function deleteByOwner(login) {
  const d = loadData();
  const before = d.collections.length;
  d.collections = d.collections.filter(c => !(hasOwner(c) && c.owner === login));
  const removed = before - d.collections.length;
  if (removed) saveData(d);
  return removed;
}

module.exports = { loadData, saveData, ownedBy, findOwned, countByOwner, deleteByOwner, migrate };
