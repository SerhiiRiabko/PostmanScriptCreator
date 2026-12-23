'use strict';
/*
 * Admin API (mounted at /api/admin behind requireAuth + requireAdmin).
 *   GET  /api/admin/users                         list (no hashes or tokens) + collection count per user
 *   POST /api/admin/users/<action>  { login }     block | unblock | confirm-email | resend-confirmation
 * The login goes in the JSON body, not the path: logins may be email addresses.
 */
const express = require('express');
const auth = require('./auth');
const mailer = require('./mailer');
const { mailLimitWait, tooMany } = require('./account');
const { str } = require('./security');
const { countByOwner } = require('./collections');

function createAdminRouter() {
  const router = express.Router();

  router.get('/users', (req, res) => {
    const data = auth.loadUsers();
    const counts = countByOwner();    // only numbers: admins cannot see other users' collections
    const list = Object.keys(data.users)
      .map(login => ({ ...auth.publicUser(login, data.users[login]), collections: counts[login] || 0 }))
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    res.json({ users: list, me: req.user });
  });

  router.post('/users/:action', async (req, res, next) => {
    try {
      const action = req.params.action;
      if (!['block', 'unblock', 'confirm-email', 'resend-confirmation'].includes(action)) {
        return res.status(404).json({ error: 'Not found' });
      }
      const login = str(req.body?.login, { max: auth.MAX_EMAIL, field: 'login' });
      const data = auth.loadUsers();
      const u = auth.getUser(data, login);
      if (!u) return res.status(404).json({ error: 'Користувача не знайдено' });
      const now = new Date().toISOString();

      if (action === 'block') {
        if (login === req.user) return res.status(400).json({ error: 'Не можна заблокувати самого себе' });
        if (auth.roleOf(u) === 'admin' && auth.statusOf(u) === 'active' && !auth.countActiveAdmins(data, login)) {
          return res.status(400).json({ error: 'Не можна заблокувати останнього активного адміністратора' });
        }
        u.status = 'blocked';
        u.blockedAt = now;
        u.sessionVersion = (Number(u.sessionVersion) || 0) + 1;   // old sessions stay dead even after unblock
      } else if (action === 'unblock') {
        u.status = 'active';
        delete u.blockedAt;
      } else if (action === 'confirm-email') {
        if (!auth.emailOf(u)) return res.status(400).json({ error: 'У користувача немає email' });
        auth.markEmailConfirmed(u);
      } else if (action === 'resend-confirmation') {
        if (!auth.emailOf(u)) return res.status(400).json({ error: 'У користувача немає email' });
        if (auth.isEmailConfirmed(u)) return res.status(400).json({ error: 'Email уже підтверджено' });
        if (!mailer.isConfigured()) return res.status(503).json({ error: 'Надсилання листів не налаштоване' });
        const wait = mailLimitWait(null, auth.emailOf(u));     // per-address limit applies to admins too
        if (wait) return tooMany(res, wait);
        const token = auth.issueToken(u, 'confirm');
        auth.saveUsers(data);
        try { await mailer.send('confirm', auth.emailOf(u), { login, token }); }
        catch { return res.status(502).json({ error: 'Не вдалося надіслати лист' }); }
        console.log('[admin] "%s" resent confirmation to "%s"', req.user, login);
        return res.json({ ok: true, user: auth.publicUser(login, u) });
      }

      u.updatedAt = now;
      auth.saveUsers(data);
      console.log('[admin] "%s": %s "%s"', req.user, action, login);
      res.json({ ok: true, user: auth.publicUser(login, u) });
    } catch (e) { next(e); }
  });

  return router;
}

module.exports = { createAdminRouter };
