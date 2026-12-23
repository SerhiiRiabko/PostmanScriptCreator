'use strict';
/*
 * Front-end of Postman Script Creator.
 * - No inline handlers: the page runs under CSP "script-src 'self'", so all
 *   events go through one delegated listener keyed on data-action.
 * - Every value from the server is escaped with esc() before it goes into HTML.
 * - API URLs are relative ("api/..."), so the app works at the site root and
 *   behind the nginx prefix /postman/.
 */
(function () {
  let collections = [];

  const $ = id => document.getElementById(id);

  /* ── API ── */
  async function api(method, path, body, isFile) {
    const opts = { method, credentials: 'same-origin', headers: {} };
    if (isFile) opts.body = body;
    else if (body) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const r = await fetch(path, opts);
    if (r.status === 401) { window.location.replace('login'); throw new Error('Сесія закінчилась'); }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || r.statusText || 'Помилка ' + r.status);
    return d;
  }

  /* ── Utils ── */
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

  function openOverlay(id) { $(id).classList.remove('hidden'); }
  function closeOverlay(id) { $(id).classList.add('hidden'); }

  const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'];
  function parseMethod(input) {
    if (!input) return 'OTHER';
    if (input.toLowerCase().startsWith('curl')) return 'POST';
    const m = input.match(/^(GET|POST|PUT|DELETE|PATCH|HEAD)/i);
    const method = m ? m[1].toUpperCase() : 'OTHER';
    return METHODS.includes(method) ? method : 'OTHER';   // used as a CSS class: whitelist only
  }
  function parseUrlDisplay(input) {
    if (!input) return '';
    if (input.toLowerCase().startsWith('curl')) {
      const m = input.match(/https?:\/\/[^\s'"]+/);
      return m ? m[0] : input.split('\n')[0];
    }
    return input.replace(/^(GET|POST|PUT|DELETE|PATCH|HEAD)\s+/i, '').split('\n')[0];
  }

  /* ── Session ── */
  async function loadMe() {
    try {
      const me = await api('GET', 'api/me');
      $('user-name').textContent = me.user;
      // Only a shortcut: the admin page and API check the role on the server.
      $('admin-link').classList.toggle('hidden', me.role !== 'admin');
    } catch { /* redirected */ }
  }
  async function logout() {
    try { await fetch('logout', { method: 'POST', credentials: 'same-origin' }); } catch { /* ignore */ }
    window.location.replace('login');
  }

  /* ── Generate ── */
  async function generateScript() {
    const input = $('input-url').value.trim();
    if (!input) { toast('Введи URL або cURL', 'error'); return; }
    const desc = $('input-desc').value.trim();
    const btn = $('btn-generate');
    const out = $('output-script');
    const saveBtn = $('btn-save');

    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Генеруємо...';
    out.value = '// Генерую...';
    saveBtn.disabled = true;

    try {
      const data = await api('POST', 'api/generate', { input, description: desc });
      out.value = data.script;
      saveBtn.disabled = false;
      toast('✅ Скрипт готовий', 'success');
    } catch (e) {
      out.value = '// Помилка: ' + e.message;
      toast('❌ ' + e.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '⚡ Script';
    }
  }

  /* ── Save dialog ── */
  async function openSaveDialog() {
    await loadCollections();
    const sel = $('save-col-select');
    sel.innerHTML = '<option value="__new__">+ Нова колекція...</option>';
    collections.forEach(c => {
      const o = document.createElement('option');
      o.value = c.id; o.textContent = c.name;
      sel.appendChild(o);
    });
    if (collections.length > 0) sel.value = collections[0].id;
    $('save-new-col-field').classList.toggle('hidden', sel.value !== '__new__');
    $('save-req-name').value = guessRequestName();
    openOverlay('overlay-save');
    $('save-req-name').focus();
  }

  function guessRequestName() {
    const raw = $('input-url').value.trim();
    const m = raw.match(/(?:GET|POST|PUT|DELETE|PATCH|HEAD)\s+(https?:\/\/[^\s]+)/i);
    const url = m ? m[1] : raw.split('\n')[0];
    try {
      const u = new URL(url.replace(/\{\{[^}]+\}\}/g, 'x'));
      const parts = u.pathname.split('/').filter(Boolean);
      return parts.length ? parts[parts.length - 1].replace(/-/g, ' ') : u.hostname;
    } catch { return ''; }
  }

  async function saveRequest() {
    const name = $('save-req-name').value.trim() || 'Request';
    const selVal = $('save-col-select').value;
    const input = $('input-url').value.trim();
    const desc = $('input-desc').value.trim();
    const script = $('output-script').value.trim();

    try {
      let colId = selVal;
      if (selVal === '__new__') {
        const newName = $('save-new-col-name').value.trim() || 'My Collection';
        colId = (await api('POST', 'api/collections', { name: newName })).id;
      }
      await api('POST', 'api/collections/' + encodeURIComponent(colId) + '/requests',
        { name, input, description: desc, script });
      closeOverlay('overlay-save');
      toast('✅ Збережено до колекції', 'success');
      await loadCollections();
    } catch (e) { toast('❌ ' + e.message, 'error'); }
  }

  /* ── Collections ── */
  async function loadCollections() {
    collections = await api('GET', 'api/collections');
  }

  async function openCollections() {
    try {
      await loadCollections();
      renderCollectionsList();
      openOverlay('overlay-collections');
    } catch (e) { toast('❌ ' + e.message, 'error'); }
  }

  const CLOSE_BTN = '<button class="btn-close" data-action="close" data-target="overlay-collections">✕</button>';

  function renderCollectionsList() {
    $('modal-title').textContent = '📁 Collections';
    $('modal-head-actions').innerHTML =
      '<button class="btn-sm btn-sm-ghost" data-action="show-create">+ Create</button>' +
      '<button class="btn-sm btn-sm-ghost" data-action="import">+ Import</button>' +
      '<button class="btn-sm btn-sm-accent" data-action="show-swagger">+ Swagger</button>' + CLOSE_BTN;

    const body = $('modal-body');
    if (!collections.length) {
      body.innerHTML = '<div class="empty-state"><div class="icon">📭</div><p>Немає колекцій.<br>Встав лінк на Swagger, створи нову або імпортуй Postman JSON.</p></div>';
      return;
    }
    body.innerHTML =
      '<table class="col-table"><thead><tr>' +
      '<th class="td-num">#</th><th>Назва</th><th class="td-count">Запитів</th><th></th>' +
      '</tr></thead><tbody>' +
      collections.map(c =>
        '<tr data-action="open-detail" data-id="' + esc(c.id) + '">' +
        '<td class="td-num">' + esc(c.num) + '</td>' +
        '<td class="td-name">' + esc(c.name) + '</td>' +
        '<td class="td-count">' + esc(c.requestCount) + '</td>' +
        '<td class="td-actions"><button class="btn-sm btn-sm-danger" data-action="delete-collection" data-id="' + esc(c.id) + '">🗑</button></td>' +
        '</tr>'
      ).join('') +
      '</tbody></table>';
  }

  async function deleteCollection(id) {
    if (!confirm('Видалити колекцію?')) return;
    try {
      await api('DELETE', 'api/collections/' + encodeURIComponent(id));
      await loadCollections();
      renderCollectionsList();
      toast('Видалено', '');
    } catch (e) { toast('❌ ' + e.message, 'error'); }
  }

  async function openDetail(id, notes) {
    let col;
    try { col = await api('GET', 'api/collections/' + encodeURIComponent(id)); }
    catch (e) { toast('❌ ' + e.message, 'error'); return; }

    $('modal-title').textContent = '← ' + col.name;
    $('modal-head-actions').innerHTML =
      '<a class="btn-sm btn-sm-ghost" style="text-decoration:none" download href="api/collections/' +
      esc(encodeURIComponent(col.id)) + '/export">⬇ Export JSON</a>' + CLOSE_BTN;

    const backBtn = '<div class="detail-back" data-action="open-collections">← Всі колекції</div>';
    const title = '<div class="detail-title">' + esc(col.name) +
      '<span style="font-size:.8rem;color:var(--text3);font-weight:400">' + esc(col.requests.length) + ' запитів</span></div>';

    if (!col.requests.length) {
      $('modal-body').innerHTML = backBtn + title + '<div class="empty-state"><p>Немає запитів.</p></div>';
      return;
    }

    let folder = '';
    const cards = col.requests.map(r => {
      const rid = esc(r.id);
      const head = r.folder && r.folder !== folder ? '<div class="folder-title">📂 ' + esc(r.folder) + '</div>' : '';
      folder = r.folder || '';
      const method = parseMethod(r.input);
      return head + '<div class="request-card">' +
        '<div class="request-card-head" data-action="toggle-card" data-id="' + rid + '">' +
        '<span class="req-method ' + method + '">' + method + '</span>' +
        '<div style="flex:1;min-width:0"><div class="req-name">' + esc(r.name) + '</div>' +
        '<div class="req-url">' + esc(parseUrlDisplay(r.input)) + '</div></div>' +
        '<span class="req-chevron" data-chevron="' + rid + '">▶</span>' +
        '</div>' +
        '<div class="request-card-body hidden" data-body="' + rid + '">' +
        (r.input
          ? '<div class="label-sm">Request</div><div class="code-block" data-code="req-' + rid + '">' + esc(r.input) + '</div>' +
            '<div class="copy-row"><button class="btn-sm btn-sm-ghost" data-action="copy" data-code="req-' + rid + '">📋 Copy Request</button></div>'
          : '') +
        (r.prerequest
          ? '<div class="label-sm" style="margin-top:12px">Pre-request script</div><div class="code-block" data-code="pre-' + rid + '">' + esc(r.prerequest) + '</div>' +
            '<div class="copy-row"><button class="btn-sm btn-sm-ghost" data-action="copy" data-code="pre-' + rid + '">📋 Copy Script</button></div>'
          : '') +
        (r.script
          ? '<div class="label-sm" style="margin-top:12px">' + (r.request ? 'Tests' : 'Script') + '</div><div class="code-block" data-code="scr-' + rid + '">' + esc(r.script) + '</div>' +
            '<div class="copy-row"><button class="btn-sm btn-sm-ghost" data-action="copy" data-code="scr-' + rid + '">📋 Copy Script</button></div>'
          : '') +
        '<div class="copy-row"><button class="btn-sm btn-sm-danger" style="margin-left:auto" data-action="delete-request" data-col="' +
          esc(col.id) + '" data-id="' + rid + '">🗑 Delete</button></div>' +
        '</div></div>';
    }).join('');

    const info = notes && notes.length
      ? '<div class="notes">' + notes.map(n => '<p>' + esc(n) + '</p>').join('') + '</div>' : '';
    $('modal-body').innerHTML = backBtn + title + info + cards;
    $('modal-body').scrollTop = 0;
  }

  // Look elements up by attribute, never by building selectors from data.
  function byData(attr, value) {
    return Array.from(document.querySelectorAll('[' + attr + ']')).find(el => el.getAttribute(attr) === value);
  }

  function toggleCard(id) {
    byData('data-body', id)?.classList.toggle('hidden');
    byData('data-chevron', id)?.classList.toggle('open');
  }

  function copyCode(key) {
    const el = Array.from(document.querySelectorAll('.code-block')).find(e => e.getAttribute('data-code') === key);
    if (!el) return;
    navigator.clipboard.writeText(el.textContent).then(() => toast('✅ Скопійовано', 'success'));
  }

  async function deleteRequest(colId, reqId) {
    if (!confirm('Видалити запит?')) return;
    try {
      await api('DELETE', 'api/collections/' + encodeURIComponent(colId) + '/requests/' + encodeURIComponent(reqId));
      toast('Видалено', '');
      openDetail(colId);
    } catch (e) { toast('❌ ' + e.message, 'error'); }
  }

  /* ── Create collection ── */
  function showCreateDialog() {
    $('create-col-name').value = '';
    openOverlay('overlay-create');
    setTimeout(() => $('create-col-name').focus(), 50);
  }
  async function createCollection() {
    const name = $('create-col-name').value.trim();
    if (!name) return;
    try {
      await api('POST', 'api/collections', { name });
      closeOverlay('overlay-create');
      toast('✅ Колекцію створено', 'success');
      await loadCollections();
      renderCollectionsList();
    } catch (e) { toast('❌ ' + e.message, 'error'); }
  }

  /* ── Swagger link ── */
  function showSwaggerDialog() {
    $('swagger-token').value = '';
    $('swagger-msg').textContent = '';
    openOverlay('overlay-swagger');
    setTimeout(() => $('swagger-url').focus(), 50);
  }
  async function importSwagger() {
    const btn = $('btn-swagger');
    const msg = $('swagger-msg');
    const url = $('swagger-url').value.trim();
    if (btn.disabled) return;
    if (!url) { msg.textContent = 'Встав посилання на Swagger'; return; }
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Створюю...';
    msg.textContent = '';
    try {
      const col = await api('POST', 'api/collections/swagger', { url, token: $('swagger-token').value });
      $('swagger-url').value = '';
      $('swagger-token').value = '';
      closeOverlay('overlay-swagger');
      openOverlay('overlay-collections');
      await loadCollections();
      await openDetail(col.id, col.notes);
      toast('✅ Готово, запитів: ' + col.requestCount, 'success');
    } catch (e) { msg.textContent = e.message; }
    finally { btn.disabled = false; btn.textContent = 'Створити колекцію'; }
  }

  /* ── Import ── */
  async function handleImport(e) {
    const file = e.target.files[0];
    if (!file) return;
    e.target.value = '';
    const name = prompt('Назва колекції (залиш порожнім = з файлу):', file.name.replace(/\.json$/i, ''));
    if (name === null) return;
    const fd = new FormData();
    fd.append('file', file);
    if (name) fd.append('name', name.slice(0, 200));
    try {
      const col = await api('POST', 'api/collections', fd, true);
      toast('✅ Імпортовано: ' + col.name + ' (' + col.requests.length + ' запитів)', 'success');
      await loadCollections();
      if (col.notes) await openDetail(col.id, col.notes); else renderCollectionsList();
    } catch (ex) { toast('❌ ' + ex.message, 'error'); }
  }

  /* ── One delegated click handler for the whole page ── */
  const ACTIONS = {
    'open-collections': () => openCollections(),
    'logout': () => logout(),
    'generate': () => generateScript(),
    'open-save': () => openSaveDialog(),
    'save-request': () => saveRequest(),
    'show-create': () => showCreateDialog(),
    'create-collection': () => createCollection(),
    'import': () => $('import-file').click(),
    'show-swagger': () => showSwaggerDialog(),
    'import-swagger': () => importSwagger(),
    'close': el => closeOverlay(el.dataset.target),
    'open-detail': el => openDetail(el.dataset.id),
    'delete-collection': el => deleteCollection(el.dataset.id),
    'toggle-card': el => toggleCard(el.dataset.id),
    'copy': el => copyCode(el.dataset.code),
    'delete-request': el => deleteRequest(el.dataset.col, el.dataset.id),
  };

  document.addEventListener('click', e => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const action = el.dataset.action;
    if (action === 'overlay-bg') {           // click on the dark backdrop only
      if (e.target === el) closeOverlay(el.id);
      return;
    }
    const fn = ACTIONS[action];
    if (fn) { e.preventDefault(); fn(el); }
  });

  $('save-col-select').addEventListener('change', e => {
    $('save-new-col-field').classList.toggle('hidden', e.target.value !== '__new__');
  });
  $('create-col-name').addEventListener('keydown', e => { if (e.key === 'Enter') createCollection(); });
  $('import-file').addEventListener('change', handleImport);
  for (const id of ['swagger-url', 'swagger-token']) {
    $(id).addEventListener('keydown', e => { if (e.key === 'Enter') importSwagger(); });
  }

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      ['overlay-collections', 'overlay-save', 'overlay-create', 'overlay-swagger'].forEach(id => {
        if (!$(id).classList.contains('hidden')) closeOverlay(id);
      });
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') generateScript();
  });

  loadMe();
})();
