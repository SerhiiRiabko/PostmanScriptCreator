#!/usr/bin/env node
'use strict';
/*
 * Manage site logins (there is no public sign-up).
 *
 *   node scripts/user.js add <login>      create a user, asks for the password twice
 *   node scripts/user.js passwd <login>   change a password (ends that user's sessions)
 *   node scripts/user.js del <login>      remove a user (ends that user's sessions)
 *   node scripts/user.js list             list logins
 *
 * The password is typed without echo. For scripts it can come from the
 * PSC_PASSWORD environment variable instead; never pass it as an argument,
 * arguments end up in shell history and `ps`.
 */
const readline = require('readline');
const auth = require('../src/auth');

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

async function main() {
  const [cmd, login] = process.argv.slice(2);
  const data = auth.loadUsers();

  if (cmd === 'list') {
    const names = Object.keys(data.users);
    console.log(names.length ? names.map(n => `${n}  (created ${data.users[n].createdAt})`).join('\n') : 'No users.');
    return;
  }
  if (!['add', 'passwd', 'del'].includes(cmd) || !login) {
    fail('Usage: node scripts/user.js add|passwd|del <login>  |  node scripts/user.js list');
  }
  if (!auth.validateUsername(login)) fail('Login: 3-32 chars, letters, digits, dot, dash, underscore.');

  if (cmd === 'del') {
    if (!data.users[login]) fail('No such user.');
    delete data.users[login];
    auth.saveUsers(data);
    console.log(`User "${login}" removed.`);
    return;
  }

  if (cmd === 'add' && data.users[login]) fail('User exists. Use: passwd ' + login);
  if (cmd === 'passwd' && !data.users[login]) fail('No such user. Use: add ' + login);

  const password = await readPassword();
  if (!auth.validatePassword(password)) fail(`Password must be at least ${auth.MIN_PASSWORD} characters.`);

  data.users[login] = {
    hash: auth.hashPassword(password),
    createdAt: data.users[login]?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  auth.saveUsers(data);
  console.log(cmd === 'add' ? `User "${login}" created.` : `Password for "${login}" changed.`);
}

main().catch(e => fail(e.message));
