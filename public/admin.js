'use strict';
/*
 * Admin panel. Same rules as app.js: no inline handlers (CSP), one delegated
 * click listener keyed on data-action, every server value escaped with esc(),
 * relative URLs only (the site lives under /postman/).
 */
(function () {
  const $ = id => document.getElementById(id);
  let me = '';

  async function api(method, path, body) {
    const opts = { method, credentials: 'same-origin', headers: {} };
    if (body) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const r = await fetch(path, opts);
    if (r.status === 401) { window.location.replace('login'); throw new Error('Сесія закінчилась'); }
    if (r.status === 403 && path.startsWith('api/admin')) { window.location.replace('./'); throw new Error('Немає доступу'); }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || r.statusText || 'Помилка ' + r.status);
    return d;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toast(msg, type = '') {
    const el = $('toast');
    el.textContent = msg; el.className = 'toast ' + type;
    void el.offsetWidth;
    el.classList.add('show');
    setTimeout(() => el.classList.remove('show'), 2800);
  }

  function fmtDate(iso) {
    if (!iso) return '<span class="muted">—</span>';
    const d = new Date(iso);
    if (isNaN(d)) return '<span class="muted">—</span>';
    return esc(d.toLocaleString('uk-UA', { dateStyle: 'short', timeStyle: 'short' }));
  }

  // Badge classes come from fixed whitelists, never from raw server strings.
  const badge = (cls, text) => '<span class="badge ' + cls + '">' + esc(text) + '</span>';

  function btn(action, login, label, cls, title) {
    return '<button class="btn-sm ' + cls + '" data-action="' + action + '" data-login="' + esc(login) + '"'
      + (title ? ' title="' + esc(title) + '"' : '') + '>' + esc(label) + '</button>';
  }

  function render(users) {
    $('count').textContent = '(' + users.length + ')';
    if (!users.length) { $('users').innerHTML = '<div class="empty">Користувачів немає</div>'; return; }
    $('users').innerHTML =
      '<table><thead><tr>' +
      '<th>Логін</th><th>Email</th><th>Підтв.</th><th>Роль</th><th>Статус</th><th>Колекцій</th><th>Створено</th><th>Останній вхід</th><th>Дії</th>' +
      '</tr></thead><tbody>' +
      users.map(u => {
        const blocked = u.status === 'blocked';
        const actions = [];
        if (blocked) actions.push(btn('unblock', u.login, 'Розблокувати', 'btn-ok'));
        else if (u.login !== me) actions.push(btn('block', u.login, 'Заблокувати', 'btn-danger'));
        if (u.email && !u.emailConfirmed) {
          actions.push(btn('confirm-email', u.login, 'Підтвердити email', 'btn-ghost', 'Позначити email як підтверджений'));
          actions.push(btn('resend-confirmation', u.login, 'Надіслати лист', 'btn-ghost', 'Надіслати лист підтвердження ще раз'));
        }
        return '<tr>' +
          '<td class="td-login">' + esc(u.login) + (u.login === me ? ' <span class="muted">(ви)</span>' : '') + '</td>' +
          '<td class="td-email">' + (u.email ? esc(u.email) : '<span class="muted">немає</span>') + '</td>' +
          '<td>' + (u.email ? (u.emailConfirmed ? badge('b-yes', 'так') : badge('b-no', 'ні')) : '<span class="muted">—</span>') + '</td>' +
          '<td>' + (u.role === 'admin' ? badge('b-admin', 'admin') : badge('b-user', 'user')) + '</td>' +
          '<td>' + (blocked ? badge('b-blocked', 'заблоковано') : badge('b-active', 'активний')) + '</td>' +
          '<td>' + esc(Number(u.collections) || 0) + '</td>' +
          '<td>' + fmtDate(u.createdAt) + '</td>' +
          '<td>' + fmtDate(u.lastLoginAt) + '</td>' +
          '<td><div class="actions">' + actions.join('') + '</div></td>' +
          '</tr>';
      }).join('') +
      '</tbody></table>';
  }

  async function load() {
    try {
      const d = await api('GET', 'api/admin/users');
      me = d.me;
      $('user-name').textContent = me;
      render(d.users);
    } catch (e) { toast('❌ ' + e.message, 'error'); }
  }

  const CONFIRM = {
    'block': l => 'Заблокувати «' + l + '»? Його активні сесії завершаться одразу.',
    'unblock': l => 'Розблокувати «' + l + '»?',
  };
  const DONE = {
    'block': 'Заблоковано', 'unblock': 'Розблоковано',
    'confirm-email': 'Email підтверджено', 'resend-confirmation': 'Лист надіслано',
  };

  async function userAction(action, login, el) {
    if (CONFIRM[action] && !confirm(CONFIRM[action](login))) return;
    el.disabled = true;
    try {
      await api('POST', 'api/admin/users/' + encodeURIComponent(action), { login });
      toast('✅ ' + DONE[action], 'success');
      await load();
    } catch (e) {
      toast('❌ ' + e.message, 'error');
      el.disabled = false;
    }
  }

  async function logout() {
    try { await fetch('logout', { method: 'POST', credentials: 'same-origin' }); } catch { /* ignore */ }
    window.location.replace('login');
  }

  document.addEventListener('click', e => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const action = el.dataset.action;
    if (action === 'reload') { e.preventDefault(); load(); return; }
    if (action === 'logout') { e.preventDefault(); logout(); return; }
    if (Object.prototype.hasOwnProperty.call(DONE, action)) { e.preventDefault(); userAction(action, el.dataset.login, el); }
  });

  load();
})();
