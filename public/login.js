'use strict';
(function () {
  const form = document.getElementById('login-form');
  const errEl = document.getElementById('error');
  const btn = document.getElementById('submit');

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const username = document.getElementById('username').value.trim();
    const password = document.getElementById('password').value;
    if (!username || !password) { errEl.textContent = 'Введи логін і пароль'; return; }

    btn.disabled = true;
    errEl.textContent = '';
    try {
      // Relative URL: works both at the site root and behind the /postman/ prefix.
      const r = await fetch('login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ username, password }),
      });
      if (r.ok) { window.location.replace('./'); return; }
      const d = await r.json().catch(() => ({}));
      errEl.textContent = d.error || 'Помилка входу';
      document.getElementById('password').value = '';
    } catch {
      errEl.textContent = 'Сервер недоступний';
    } finally {
      btn.disabled = false;
    }
  });
})();
