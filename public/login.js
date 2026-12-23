'use strict';
(function () {
  const form = document.getElementById('login-form');
  const msgEl = document.getElementById('error');
  const btn = document.getElementById('submit');
  const resendBtn = document.getElementById('resend');
  let unconfirmedId = '';   // login/email of the account waiting for email confirmation

  // Notices after other pages redirect here (fixed texts, nothing taken from the URL is shown).
  const NOTICES = {
    reset: 'Пароль змінено. Увійди з новим паролем.',
    confirmed: 'Email підтверджено. Тепер можна увійти.',
  };
  const m = new URLSearchParams(window.location.search).get('m');
  if (m && Object.prototype.hasOwnProperty.call(NOTICES, m)) PSC.show(msgEl, NOTICES[m], 'ok');

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const username = document.getElementById('username').value.trim();
    const password = document.getElementById('password').value;
    if (!username || !password) { PSC.show(msgEl, 'Введи логін (або email) і пароль'); return; }

    btn.disabled = true;
    PSC.show(msgEl, '');
    resendBtn.classList.add('hidden');
    try {
      // Relative URL: works both at the site root and behind the /postman/ prefix.
      const r = await PSC.postJson('login', { username, password });
      if (r.ok) { window.location.replace('./'); return; }
      PSC.show(msgEl, r.data.error || 'Помилка входу');
      if (r.data.code === 'email_unconfirmed') {
        unconfirmedId = username;
        resendBtn.classList.remove('hidden');
      }
      document.getElementById('password').value = '';
    } catch {
      PSC.show(msgEl, 'Сервер недоступний');
    } finally {
      btn.disabled = false;
    }
  });

  async function resend() {
    if (!unconfirmedId) return;
    resendBtn.disabled = true;
    try {
      const r = await PSC.postJson('resend-confirmation', { identifier: unconfirmedId });
      PSC.show(msgEl, r.data.message || r.data.error || 'Помилка', r.ok ? 'ok' : '');
    } catch {
      PSC.show(msgEl, 'Сервер недоступний');
    } finally {
      resendBtn.disabled = false;
    }
  }

  document.addEventListener('click', e => {
    const el = e.target.closest('[data-action]');
    if (el && el.dataset.action === 'resend') { e.preventDefault(); resend(); }
  });
})();
