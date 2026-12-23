'use strict';
(function () {
  const form = document.getElementById('reset-form');
  const msgEl = document.getElementById('msg');
  const btn = document.getElementById('submit');
  const token = PSC.takeToken('reset');

  if (!token) {
    form.classList.add('hidden');
    PSC.show(msgEl, 'Посилання неповне. Відкрий його з листа ще раз або запроси нове.');
    form.parentNode.insertBefore(msgEl, form);
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const password = document.getElementById('password').value;
    const password2 = document.getElementById('password2').value;
    if (password.length < PSC.MIN_PASSWORD) { PSC.show(msgEl, 'Пароль має бути щонайменше 10 символів.'); return; }
    if (password !== password2) { PSC.show(msgEl, 'Паролі не збігаються.'); return; }

    btn.disabled = true;
    PSC.show(msgEl, '');
    try {
      const r = await PSC.postJson('reset', { token, password, password2 });
      if (r.ok) { window.location.replace('login?m=reset'); return; }
      PSC.show(msgEl, r.data.error || 'Помилка');
    } catch {
      PSC.show(msgEl, 'Сервер недоступний');
    } finally {
      btn.disabled = false;
    }
  });
})();
