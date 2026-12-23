'use strict';
/*
 * Helpers shared by the public auth pages. Loaded as an external file (CSP
 * "script-src 'self'"); messages are set with textContent only, never innerHTML.
 * URLs are relative, so the pages work at the site root and behind /postman/.
 */
window.PSC = (function () {
  async function postJson(url, body) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, data };
  }

  /* kind: '' (error, red) | 'ok' (green) | 'info' (grey) */
  function show(el, text, kind) {
    el.textContent = text || '';
    el.className = 'msg' + (kind ? ' ' + kind : '');
  }

  /* Reads ?token=... and removes it from the address bar (and from history). */
  function takeToken(page) {
    const token = new URLSearchParams(window.location.search).get('token') || '';
    if (token) window.history.replaceState(null, '', page);
    return token;
  }

  return { postJson, show, takeToken, MIN_PASSWORD: 10 };
})();
