#!/usr/bin/env node
'use strict';
/*
 * Manage site users from the server shell.
 *
 *   node scripts/user.js add <login>              create a user, asks for the password twice
 *   node scripts/user.js passwd <login>           change a password (ends that user's sessions)
 *   node scripts/user.js del <login> [--keep-collections]
 *                                                 remove a user (ends that user's sessions) and
 *                                                 their collections; with the flag the collections
 *                                                 stay, ownerless-by-login (a future user with the
 *                                                 same login would get them)
 *   node scripts/user.js email <login> <email>    set/replace the email and mark it confirmed
 *   node scripts/user.js role <login> admin|user  give or take admin rights
 *   node scripts/user.js block <login>            block (ends that user's sessions at once)
 *   node scripts/user.js unblock <login>
 *   node scripts/user.js list                     logins with email, role, status
 *
 * Users may also sign up on the site (page "register"). Records created before
 * email/roles existed keep working: no email, role "user", status "active".
 *
 * The password is typed without echo. For scripts it can come from the
 * PSC_PASSWORD environment variable instead; never pass it as an argument,
 * arguments end up in shell history and `ps`.
 */
const path = require('path');
const readline = require('readline');
// Same .env as the app (LEGACY_COLLECTIONS_OWNER matters when collections are touched).
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const auth = require('../src/auth');
const collections = require('../src/collections');

function askHidden(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = s => { if (s.includes(question)) rl.output.write(s); };
    rl.question(question, answer => { rl.close(); process.stdout.write('\n'); resolve(answer); });
  });
}

async function readPassword() {
  if (process.env.PSC_PASSWORD) return process.env.PSC_PASSWORD;
  if (!process.stdin.isTTY) fail('No terminal: set PSC_PASSWORD to pass the password.');
  const p1 = await askHidden('Password: ');
  const p2 = await askHidden('Repeat password: ');
  if (p1 !== p2) fail('Passwords do not match.');
  return p1;
}

function fail(msg) { console.error(msg); process.exit(1); }

const USAGE = [
  'Usage:',
  '  node scripts/user.js add|passwd|block|unblock <login>',
  '  node scripts/user.js del <login> [--keep-collections]',
  '  node scripts/user.js email <login> <email>',
  '  node scripts/user.js role <login> admin|user',
  '  node scripts/user.js list',
].join('\n');

function pad(s, n) { s = String(s); return s.length >= n ? s : s + ' '.repeat(n - s.length); }

function list(data) {
  const names = Object.keys(data.users);
  if (!names.length) { console.log('No users.'); return; }
  const counts = collections.countByOwner();
  const rows = names.map(n => {
    const u = data.users[n];
    const email = auth.emailOf(u);
    return [n, email ? email + (auth.isEmailConfirmed(u) ? '' : ' (unconfirmed)') : '(no email)',
      auth.roleOf(u), auth.statusOf(u), String(counts[n] || 0), u.createdAt || '', u.lastLoginAt || '-'];
  });
  const head = ['LOGIN', 'EMAIL', 'ROLE', 'STATUS', 'COLLECTIONS', 'CREATED', 'LAST LOGIN'];
  const w = head.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)) + 2);
  console.log(head.map((h, i) => pad(h, w[i])).join('').trimEnd());
  for (const r of rows) console.log(r.map((c, i) => pad(c, w[i])).join('').trimEnd());
}

async function main() {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter(a => a.startsWith('--')));
  const [cmd, login, arg] = args.filter(a => !a.startsWith('--'));
  const unknown = [...flags].filter(f => !(cmd === 'del' && f === '--keep-collections'));
  if (unknown.length) fail('Unknown option: ' + unknown.join(' ') + '\n' + USAGE);
  const data = auth.loadUsers();

  if (cmd === 'list') { list(data); return; }
  if (!['add', 'passwd', 'del', 'email', 'role', 'block', 'unblock'].includes(cmd) || !login) fail(USAGE);

  if (cmd === 'add') {
    if (!auth.validateLogin(login)) {
      fail('Login: 3-32 chars (letters, digits, dot, dash, underscore) or a lowercase email address.');
    }
    if (auth.loginInUse(data, login) || (login.includes('@') && auth.emailInUse(data, login))) {
      fail('This login (or an email equal to it) is already taken. Use: passwd <login>');
    }
  } else if (!auth.getUser(data, login)) {
    fail('No such user. See: node scripts/user.js list');
  }
  const user = auth.getUser(data, login);
  const now = new Date().toISOString();

  if (cmd === 'del') {
    delete data.users[login];
    auth.saveUsers(data);
    console.log(`User "${login}" removed.`);
    if (flags.has('--keep-collections')) {
      const kept = collections.countByOwner()[login] || 0;
      console.log(`${kept} collection(s) of "${login}" kept. Nobody can see them now; `
        + `a user created later with the login "${login}" would own them again.`);
    } else {
      console.log(`${collections.deleteByOwner(login)} collection(s) of "${login}" deleted.`);
    }
    return;
  }

  if (cmd === 'email') {
    const email = auth.normalizeEmail(arg);
    if (!auth.validateEmail(email)) fail('Usage: node scripts/user.js email <login> <email>  (valid address, max 254 chars)');
    if (auth.emailInUse(data, email, login)) fail('This email already belongs to another user.');
    user.email = email;
    user.emailConfirmed = true;
    user.emailConfirmedAt = now;
    if (user.tokens) { delete user.tokens.confirm; delete user.tokens.reset; }
    user.updatedAt = now;
    auth.saveUsers(data);
    console.log(`Email of "${login}" set to ${email} (confirmed).`);
    return;
  }

  if (cmd === 'role') {
    if (!auth.ROLES.includes(arg)) fail('Usage: node scripts/user.js role <login> admin|user');
    if (arg === 'user' && auth.roleOf(user) === 'admin' && !auth.countActiveAdmins(data, login)) {
      console.warn('Warning: this was the last active admin; nobody will be able to open the admin panel.');
    }
    user.role = arg;
    user.updatedAt = now;
    auth.saveUsers(data);
    console.log(`Role of "${login}" is now ${arg}.`);
    return;
  }

  if (cmd === 'block' || cmd === 'unblock') {
    if (cmd === 'block') {
      if (auth.roleOf(user) === 'admin' && auth.statusOf(user) === 'active' && !auth.countActiveAdmins(data, login)) {
        console.warn('Warning: this is the last active admin; unblock it from here later if needed.');
      }
      user.status = 'blocked';
      user.blockedAt = now;
      user.sessionVersion = (Number(user.sessionVersion) || 0) + 1;   // ends current sessions
    } else {
      user.status = 'active';
      delete user.blockedAt;
    }
    user.updatedAt = now;
    auth.saveUsers(data);
    console.log(`User "${login}" ${cmd === 'block' ? 'blocked' : 'unblocked'}.`);
    return;
  }

  // add | passwd
  const password = await readPassword();
  if (!auth.validatePassword(password)) fail(`Password must be ${auth.MIN_PASSWORD}-${auth.MAX_PASSWORD} characters.`);

  if (cmd === 'add') {
    const orphaned = collections.countByOwner()[login] || 0;
    if (orphaned) console.warn(`Note: ${orphaned} kept collection(s) with owner "${login}" now belong to this new user.`);
    const u = { hash: auth.hashPassword(password), role: 'user', status: 'active', createdAt: now, updatedAt: now };
    if (login.includes('@')) { u.email = login; u.emailConfirmed = true; u.emailConfirmedAt = now; }
    data.users[login] = u;
  } else {
    user.hash = auth.hashPassword(password);   // keeps email, role, status
    user.updatedAt = now;
    if (user.tokens) delete user.tokens.reset;
  }
  auth.saveUsers(data);
  console.log(cmd === 'add' ? `User "${login}" created.` : `Password for "${login}" changed.`);
}

main().catch(e => fail(e.message));
