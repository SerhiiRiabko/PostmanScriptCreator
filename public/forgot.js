'use strict';
(function () {
  const form = document.getElementById('forgot-form');
  const msgEl = document.getElementById('msg');
  const btn = document.getElementById('submit');

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const email = document.getElementById('email').value.trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { PSC.show(msgEl, 'Вкажи коректний email.'); return; }

    btn.disabled = true;
    PSC.show(msgEl, '');
    try {
      const r = await PSC.postJson('forgot', { email });
      PSC.show(msgEl, r.ok ? r.data.message : (r.data.error || 'Помилка'), r.ok ? 'ok' : '');
    } catch {
      PSC.show(msgEl, 'Сервер недоступний');
    } finally {
      btn.disabled = false;
    }
  });
})();
