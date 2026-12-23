'use strict';
/* The token is POSTed by this script, so a mail scanner that only GETs the link confirms nothing. */
(function () {
  const msgEl = document.getElementById('msg');
  const token = PSC.takeToken('confirm');

  async function run() {
    if (!token) { PSC.show(msgEl, 'Посилання неповне. Відкрий його з листа ще раз.'); return; }
    try {
      const r = await PSC.postJson('confirm', { token });
      if (r.ok) { window.location.replace('login?m=confirmed'); return; }
      PSC.show(msgEl, r.data.error || 'Не вдалося підтвердити email');
    } catch {
      PSC.show(msgEl, 'Сервер недоступний');
    }
  }
  run();
})();
