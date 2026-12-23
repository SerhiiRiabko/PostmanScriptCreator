'use strict';
(function () {
  const form = document.getElementById('register-form');
  const msgEl = document.getElementById('msg');
  const doneEl = document.getElementById('done');
  const btn = document.getElementById('submit');
  const val = id => document.getElementById(id).value;

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const email = val('email').trim();
    const login = val('login').trim();
    const password = val('password');
    const password2 = val('password2');

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { PSC.show(msgEl, 'Вкажи коректний email.'); return; }
    if (password.length < PSC.MIN_PASSWORD) { PSC.show(msgEl, 'Пароль має бути щонайменше 10 символів.'); return; }
    if (password !== password2) { PSC.show(msgEl, 'Паролі не збігаються.'); return; }

    btn.disabled = true;
    PSC.show(msgEl, '');
    try {
      const r = await PSC.postJson('register', { email, login, password, password2 });
      if (r.ok) {
        form.classList.add('hidden');
        doneEl.textContent = r.data.message || 'Перевір пошту.';
        doneEl.classList.remove('hidden');
        return;
      }
      PSC.show(msgEl, r.data.error || 'Помилка реєстрації');
    } catch {
      PSC.show(msgEl, 'Сервер недоступний');
    } finally {
      btn.disabled = false;
    }
  });
})();
