'use strict';
/*
 * Public account endpoints (no session needed): sign-up, email confirmation,
 * "send the link again", forgot / reset password.
 *  - Every endpoint that sends mail shares one limiter: at most 3 requests per
 *    15 minutes per target email AND per IP, then 429 with Retry-After.
 *  - Answers do not reveal whether an email is registered: sign-up with a taken
 *    email, forgot and resend all return the same generic text. Forgot and resend
 *    send in the background so response time does not tell either.
 *  - Tokens never appear in logs or responses; links are built from APP_BASE_URL.
 */
const express = require('express');
const auth = require('./auth');
const mailer = require('./mailer');
const { clientIp, createLimiter, rateLimit, str } = require('./security');
const { countByOwner } = require('./collections');

function ownsCollections(login) {
  const l = login.toLowerCase();
  return Object.keys(countByOwner()).some(owner => owner.toLowerCase() === l);
}

const MAIL_WINDOW_MS = 15 * 60 * 1000;
const MAIL_MAX = 3;
const mailByIp    = createLimiter({ windowMs: MAIL_WINDOW_MS, max: MAIL_MAX });
const mailByEmail = createLimiter({ windowMs: MAIL_WINDOW_MS, max: MAIL_MAX });

const MSG = {
  registered: 'Готово! Ми надіслали лист на вказану адресу — перейди за посиланням у ньому, щоб підтвердити email. '
    + 'Якщо листа немає кілька хвилин, перевір папку «Спам».',
  resent: 'Якщо обліковий запис чекає на підтвердження email, ми надіслали новий лист з посиланням. '
    + 'Попередні посилання більше не діють.',
  forgot: 'Якщо цей email зареєстровано і підтверджено, ми надіслали на нього посилання для зміни пароля. '
    + 'Воно дійсне 1 годину.',
  badLink: 'Посилання недійсне, вже використане або застаріле.',
  mailOff: 'Надсилання листів зараз не налаштоване. Звернись до адміністратора.',
  mailFail: 'Не вдалося надіслати лист. Спробуй трохи пізніше.',
};

function tooMany(res, wait) {
  res.setHeader('Retry-After', String(wait));
  return res.status(429).json({
    error: 'Забагато запитів на надсилання листів. Спробуй через ' + Math.ceil(wait / 60) + ' хв.',
    retryAfter: wait,
  });
}

/* Checks and counts one mail request. Returns seconds to wait (0 = go ahead). ip may be null (admin). */
function mailLimitWait(ip, email) {
  const ipKey = ip ? 'ip:' + ip : null;
  const emailKey = 'email:' + String(email || '').toLowerCase();
  const wait = Math.max(ipKey ? mailByIp.blockedFor(ipKey) : 0, mailByEmail.blockedFor(emailKey));
  if (wait) return wait;
  if (ipKey) mailByIp.hit(ipKey);
  mailByEmail.hit(emailKey);
  return 0;
}

function mailOff(res, what) {
  console.error('[mail] %s refused: mail is not configured (RESEND_API_KEY / MAIL_FROM / APP_BASE_URL)', what);
  return res.status(503).json({ error: MSG.mailOff });
}

/* Background send for answers that must not depend on whether the account exists. */
function sendLater(type, to, params) {
  mailer.send(type, to, params).catch(() => { /* logged by the mailer */ });
}

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

function createAccountRouter() {
  const router = express.Router();
  // Token endpoints: 256-bit tokens cannot be guessed, but keep scanners slow anyway.
  const tokenLimit = rateLimit({
    windowMs: 15 * 60 * 1000, max: 20, keyFn: req => 'tok:' + clientIp(req),
    message: 'Забагато спроб. Спробуй через кілька хвилин.',
  });

  /* ── Sign-up ── */
  router.post('/register', wrap(async (req, res) => {
    if (!mailer.isConfigured()) return mailOff(res, 'registration');
    const b = req.body || {};
    const email = auth.normalizeEmail(str(b.email, { max: 320, field: 'email' }));
    let login = str(b.login, { max: 320, field: 'login' }).trim();
    const password = str(b.password, { max: 1024, field: 'password' });
    const password2 = str(b.password2, { max: 1024, field: 'password2' });

    if (!auth.validateEmail(email)) return res.status(400).json({ error: 'Вкажи коректний email (до 254 символів).' });
    if (!login) login = email;
    else if (login.includes('@')) {
      login = login.toLowerCase();
      if (login !== email) return res.status(400).json({ error: 'Логін у вигляді email має збігатися з твоїм email.' });
    } else if (!auth.validateUsername(login)) {
      return res.status(400).json({ error: 'Логін: 3–32 символи — латинські літери, цифри, крапка, дефіс, підкреслення.' });
    }
    if (!auth.validatePassword(password)) {
      return res.status(400).json({ error: `Пароль має бути від ${auth.MIN_PASSWORD} до ${auth.MAX_PASSWORD} символів.` });
    }
    if (password !== password2) return res.status(400).json({ error: 'Паролі не збігаються.' });

    const ip = clientIp(req);
    const wait = mailLimitWait(ip, email);
    if (wait) return tooMany(res, wait);

    const hash = auth.hashPassword(password);   // done on every path: same cost whether the email exists or not
    const data = auth.loadUsers();

    // A taken login is reported (unavoidable for sign-up); checked before the email so the
    // answer says nothing about the email.
    if (login !== email && auth.loginInUse(data, login)) {
      return res.status(409).json({ error: 'Цей логін уже зайнятий — обери інший.' });
    }
    // Collections kept after "user.js del --keep-collections" still carry this login as owner:
    // a stranger must not inherit them by signing up under the same name.
    if (ownsCollections(login)) {
      return res.status(409).json({ error: 'Цей логін уже зайнятий — обери інший.' });
    }

    if (auth.emailInUse(data, email)) {
      // Same answer as a fresh sign-up; the owner of the address gets a letter instead.
      const existing = auth.loginByEmail(data, email);
      const u = auth.getUser(data, existing);
      try {
        if (u && auth.emailOf(u) === email && auth.loginState(u) === 'email_unconfirmed') {
          const token = auth.issueToken(u, 'confirm');
          auth.saveUsers(data);
          await mailer.send('confirm', email, { login: existing, token });
        } else {
          await mailer.send('alreadyRegistered', email, { login: existing });
        }
      } catch { return res.status(502).json({ error: MSG.mailFail }); }
      console.warn('[auth] sign-up with an existing email (%s) from %s', mailer.maskEmail(email), ip);
      return res.json({ ok: true, message: MSG.registered });
    }

    const now = new Date().toISOString();
    const user = { hash, email, emailConfirmed: false, role: 'user', status: 'active', createdAt: now, updatedAt: now };
    const token = auth.issueToken(user, 'confirm');
    data.users[login] = user;
    auth.saveUsers(data);

    try {
      await mailer.send('confirm', email, { login, token });
    } catch {
      // Undo, so the person can simply try again (only if nothing touched the record meanwhile).
      const d2 = auth.loadUsers();
      const u2 = auth.getUser(d2, login);
      if (u2 && !u2.emailConfirmed && u2.createdAt === now) { delete d2.users[login]; auth.saveUsers(d2); }
      return res.status(502).json({ error: MSG.mailFail });
    }
    console.log('[auth] registered "%s" (%s) from %s', login, mailer.maskEmail(email), ip);
    mailer.notifyAdmin('newUser', { login, email });
    res.json({ ok: true, message: MSG.registered });
  }));

  /* ── Email confirmation (the page POSTs the token, so link scanners doing GET change nothing) ── */
  router.post('/confirm', tokenLimit, (req, res) => {
    const token = str(req.body?.token, { max: 200, field: 'token' });
    const data = auth.loadUsers();
    const login = auth.consumeToken(data, 'confirm', token);
    if (!login) return res.status(400).json({ error: MSG.badLink + ' Увійди й надішли лист ще раз.' });
    const u = auth.getUser(data, login);
    auth.markEmailConfirmed(u);
    u.updatedAt = new Date().toISOString();
    auth.saveUsers(data);
    console.log('[auth] email confirmed for "%s"', login);
    res.json({ ok: true, message: 'Email підтверджено! Тепер можна увійти.' });
  });

  /* ── Send the confirmation link again (login or email) ── */
  router.post('/resend-confirmation', (req, res) => {
    if (!mailer.isConfigured()) return mailOff(res, 'resend-confirmation');
    const id = str(req.body?.identifier, { max: 320, field: 'identifier' }).trim();
    if (!id || id.length > auth.MAX_EMAIL) return res.status(400).json({ error: 'Вкажи логін або email.' });
    const data = auth.loadUsers();
    const login = auth.findLogin(data, id);
    const u = auth.getUser(data, login);
    const wait = mailLimitWait(clientIp(req), (u && auth.emailOf(u)) || id.toLowerCase());
    if (wait) return tooMany(res, wait);
    if (u && auth.loginState(u) === 'email_unconfirmed') {
      const token = auth.issueToken(u, 'confirm');   // older links stop working
      auth.saveUsers(data);
      sendLater('confirm', auth.emailOf(u), { login, token });
    }
    res.json({ ok: true, message: MSG.resent });
  });

  /* ── Forgot password: by email only; sent only to that exact, confirmed address ── */
  router.post('/forgot', (req, res) => {
    if (!mailer.isConfigured()) return mailOff(res, 'forgot');
    const email = auth.normalizeEmail(str(req.body?.email, { max: 320, field: 'email' }));
    if (!auth.validateEmail(email)) return res.status(400).json({ error: 'Вкажи коректний email.' });
    const wait = mailLimitWait(clientIp(req), email);
    if (wait) return tooMany(res, wait);
    const data = auth.loadUsers();
    const login = Object.keys(data.users).find(k => auth.emailOf(data.users[k]) === email);
    const u = auth.getUser(data, login);
    if (u && auth.isEmailConfirmed(u) && auth.statusOf(u) === 'active') {
      const token = auth.issueToken(u, 'reset');     // older reset links stop working
      auth.saveUsers(data);
      sendLater('reset', email, { login, token });
    }
    res.json({ ok: true, message: MSG.forgot });
  });

  /* ── Set a new password with a reset token ── */
  router.post('/reset', tokenLimit, (req, res) => {
    const token = str(req.body?.token, { max: 200, field: 'token' });
    const password = str(req.body?.password, { max: 1024, field: 'password' });
    const password2 = str(req.body?.password2, { max: 1024, field: 'password2' });
    // Check the password before using the token, so a typo does not burn the link.
    if (!auth.validatePassword(password)) {
      return res.status(400).json({ error: `Пароль має бути від ${auth.MIN_PASSWORD} до ${auth.MAX_PASSWORD} символів.` });
    }
    if (password !== password2) return res.status(400).json({ error: 'Паролі не збігаються.' });
    const hash = auth.hashPassword(password);
    const data = auth.loadUsers();
    const login = auth.consumeToken(data, 'reset', token);
    if (!login) return res.status(400).json({ error: MSG.badLink + ' Запроси нове на сторінці «Забули пароль?».' });
    const u = auth.getUser(data, login);
    u.hash = hash;                       // new hash -> new fingerprint -> every old session is dead
    u.updatedAt = new Date().toISOString();
    auth.markEmailConfirmed(u);          // the link proved ownership of the address
    auth.saveUsers(data);
    console.log('[auth] password reset for "%s" from %s', login, clientIp(req));
    res.json({ ok: true, message: 'Пароль змінено. Увійди з новим паролем.' });
  });

  return router;
}

module.exports = { createAccountRouter, mailLimitWait, tooMany, MAIL_MAX, MAIL_WINDOW_MS };
