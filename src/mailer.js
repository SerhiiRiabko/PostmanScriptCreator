'use strict';
/*
 * Transactional email through the Resend HTTP API (POST https://api.resend.com/emails).
 *  - Config: RESEND_API_KEY, MAIL_FROM ("Name <addr@verified-domain>"), APP_BASE_URL
 *    (public address of the site, used for links in letters; never taken from the
 *    request's Host header, so links cannot be pointed elsewhere).
 *    Optional ADMIN_NOTIFY_EMAIL: the owner's inbox. It is the Reply-To of every
 *    letter (a user's reply reaches the owner) and receives "new user" notices.
 *  - Without config the app still runs; sign-up and password reset report that mail is off.
 *  - Every dynamic value is HTML-escaped. Tokens and links are never logged, and
 *    neither is the axios error object (it holds the API key and the letter body).
 */
const axios = require('axios');

const RESEND_URL = 'https://api.resend.com/emails';
const APP_NAME = 'Postman Script Creator';

class MailError extends Error {}

function config() {
  return {
    key: process.env.RESEND_API_KEY || '',
    from: process.env.MAIL_FROM || '',
    base: String(process.env.APP_BASE_URL || '').replace(/\/+$/, ''),
    admin: String(process.env.ADMIN_NOTIFY_EMAIL || '').trim(),
  };
}

function isConfigured() {
  const c = config();
  return !!(c.key && c.from && /^https?:\/\/[^\s/]+/i.test(c.base));
}

function checkConfig() {
  if (!isConfigured()) {
    console.warn('[mail] RESEND_API_KEY, MAIL_FROM or APP_BASE_URL is not set: '
      + 'registration, confirmation and password reset emails are disabled.');
  }
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/* "user@example.com" -> "u***@example.com" for logs. */
function maskEmail(e) {
  const [local, domain] = String(e).split('@');
  return (local ? local[0] : '') + '***@' + (domain || '');
}

function pageUrl(page, token) {
  return config().base + '/' + page + (token ? '?token=' + encodeURIComponent(token) : '');
}

/* One simple layout: dark-orange header like the site, paragraphs, optional button. */
function layout({ title, paragraphs, button, footer }) {
  const p = s => '<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#1e293b">' + s + '</p>';
  const btn = button
    ? '<p style="margin:22px 0"><a href="' + esc(button.url) + '" style="display:inline-block;padding:11px 22px;'
      + 'border-radius:7px;background:#f7931e;color:#ffffff;font-weight:600;text-decoration:none">'
      + esc(button.label) + '</a></p>'
      + p('Якщо кнопка не працює, скопіюй посилання в браузер:<br><span style="word-break:break-all;color:#475569">'
      + esc(button.url) + '</span>')
    : '';
  return '<!DOCTYPE html><html lang="uk"><head><meta charset="UTF-8"><title>' + esc(title) + '</title></head>'
    + '<body style="margin:0;padding:24px;background:#f1f5f9;font-family:-apple-system,Segoe UI,Arial,sans-serif">'
    + '<div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0">'
    + '<div style="background:#ff6b35;background:linear-gradient(135deg,#ff6b35,#f7931e);padding:18px 24px;'
    + 'color:#ffffff;font-size:17px;font-weight:700">' + esc(APP_NAME) + '</div>'
    + '<div style="padding:24px">' + paragraphs.map(p).join('') + btn
    + (footer ? '<p style="margin:18px 0 0;font-size:13px;line-height:1.5;color:#64748b">' + footer + '</p>' : '')
    + '</div></div></body></html>';
}

/* ── Letters. Return { subject, html, text }; every argument is escaped in HTML. ── */
function confirmLetter({ login, token }) {
  const url = pageUrl('confirm', token);
  return {
    subject: 'Підтвердь email — ' + APP_NAME,
    html: layout({
      title: 'Підтвердження email',
      paragraphs: [
        'Привіт, <b>' + esc(login) + '</b>!',
        'Щоб завершити реєстрацію в ' + esc(APP_NAME) + ', підтвердь свою адресу email.',
      ],
      button: { url, label: 'Підтвердити email' },
      footer: 'Посилання дійсне 24 години і спрацює лише один раз. '
        + 'Якщо ти не реєструвався(-лась), просто проігноруй цей лист.',
    }),
    text: 'Привіт, ' + login + '!\n\n'
      + 'Щоб завершити реєстрацію в ' + APP_NAME + ', підтвердь свою адресу email за посиланням:\n'
      + url + '\n\n'
      + 'Посилання дійсне 24 години і спрацює лише один раз.\n'
      + 'Якщо ти не реєструвався(-лась), просто проігноруй цей лист.\n',
  };
}

function resetLetter({ login, token }) {
  const url = pageUrl('reset', token);
  return {
    subject: 'Відновлення пароля — ' + APP_NAME,
    html: layout({
      title: 'Відновлення пароля',
      paragraphs: [
        'Привіт, <b>' + esc(login) + '</b>!',
        'Хтось (сподіваємось, ти) попросив скинути пароль до ' + esc(APP_NAME) + '. Встанови новий пароль:',
      ],
      button: { url, label: 'Встановити новий пароль' },
      footer: 'Посилання дійсне 1 годину і спрацює лише один раз. Після зміни пароля всі активні входи завершаться. '
        + 'Якщо ти не просив(-ла) скидання — проігноруй лист, пароль не зміниться.',
    }),
    text: 'Привіт, ' + login + '!\n\n'
      + 'Хтось (сподіваємось, ти) попросив скинути пароль до ' + APP_NAME + '. Встанови новий пароль за посиланням:\n'
      + url + '\n\n'
      + 'Посилання дійсне 1 годину і спрацює лише один раз. Після зміни пароля всі активні входи завершаться.\n'
      + 'Якщо ти не просив(-ла) скидання — проігноруй лист, пароль не зміниться.\n',
  };
}

function alreadyRegisteredLetter({ login }) {
  const loginUrl = pageUrl('login');
  const forgotUrl = pageUrl('forgot');
  return {
    subject: 'Спроба реєстрації — ' + APP_NAME,
    html: layout({
      title: 'Спроба реєстрації',
      paragraphs: [
        'Хтось спробував зареєструватися в ' + esc(APP_NAME) + ' з цією адресою email, '
          + 'але обліковий запис з нею вже існує (логін: <b>' + esc(login) + '</b>).',
        'Якщо це був ти — просто увійди. Забув пароль? '
          + '<a href="' + esc(forgotUrl) + '" style="color:#ea580c">Віднови його</a>.',
      ],
      button: { url: loginUrl, label: 'Увійти' },
      footer: 'Якщо це був не ти — нічого робити не потрібно, твій обліковий запис не змінився.',
    }),
    text: 'Хтось спробував зареєструватися в ' + APP_NAME + ' з цією адресою email, '
      + 'але обліковий запис з нею вже існує (логін: ' + login + ').\n\n'
      + 'Увійти: ' + loginUrl + '\n'
      + 'Забув пароль? Віднови: ' + forgotUrl + '\n\n'
      + 'Якщо це був не ти — нічого робити не потрібно, твій обліковий запис не змінився.\n',
  };
}

/* To the owner (ADMIN_NOTIFY_EMAIL): someone has just signed up. */
function newUserLetter({ login, email }) {
  const adminUrl = pageUrl('admin');
  return {
    subject: 'Новий користувач: ' + login + ' — ' + APP_NAME,
    html: layout({
      title: 'Новий користувач',
      paragraphs: [
        'Зареєструвався новий користувач.',
        'Логін: <b>' + esc(login) + '</b><br>Email: <b>' + esc(email) + '</b>',
        'Email ще не підтверджено: увійти він зможе після переходу за посиланням з листа.',
      ],
      button: { url: adminUrl, label: 'Відкрити адмін-панель' },
      footer: 'Заблокувати користувача можна в адмін-панелі.',
    }),
    text: 'Зареєструвався новий користувач.\n\nЛогін: ' + login + '\nEmail: ' + email + '\n\n'
      + 'Email ще не підтверджено: увійти він зможе після переходу за посиланням з листа.\n'
      + 'Адмін-панель: ' + adminUrl + '\n',
  };
}

const LETTERS = {
  confirm: confirmLetter, reset: resetLetter,
  alreadyRegistered: alreadyRegisteredLetter, newUser: newUserLetter,
};

/* Sends one letter. Resolves with the Resend id, rejects with MailError (message safe to log). */
async function send(type, to, params) {
  if (!isConfigured()) throw new MailError('mail is not configured');
  const make = LETTERS[type];
  if (!make) throw new MailError('unknown letter type');
  const { key, from, admin } = config();
  const letter = make(params);
  const body = { from, to: [to], subject: letter.subject, html: letter.html, text: letter.text };
  if (admin) body.reply_to = admin;   // replies from users go to the owner
  try {
    const r = await axios.post(RESEND_URL, body,
      { headers: { Authorization: 'Bearer ' + key }, timeout: 15000 });
    const id = r.data && r.data.id;
    console.log('[mail] "%s" to %s accepted, id=%s', type, maskEmail(to), id);
    return id;
  } catch (e) {
    const status = e.response ? e.response.status : (e.code || 'network');
    const msg = e.response && e.response.data && typeof e.response.data.message === 'string'
      ? e.response.data.message.slice(0, 200) : '';
    console.error('[mail] "%s" to %s failed: %s %s', type, maskEmail(to), status, msg);
    throw new MailError('mail send failed');
  }
}

/* Fire-and-forget notice to the owner; silently skipped when ADMIN_NOTIFY_EMAIL is not set. */
function notifyAdmin(type, params) {
  const { admin } = config();
  if (!admin || !isConfigured()) return;
  send(type, admin, params).catch(() => { /* already logged */ });
}

module.exports = { isConfigured, checkConfig, send, notifyAdmin, MailError, esc, maskEmail };
