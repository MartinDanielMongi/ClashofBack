import { testDatabase } from './database/testing.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createAuth } from './auth.js';
test('registro, sesiones, identidad y autorización del líder', async (t) => {
  const old = process.env.COC_API_TOKEN;
  process.env.COC_API_TOKEN = 'test-server-token';
  let role = 'leader',
    available = true,
    denial,
    gameToken = 'valid',
    mailUrl;
  const origin = 'http://127.0.0.1:5173';
  const { router, db } = createAuth({
    db: await testDatabase(),
    adminEmail: 'site-owner@example.com',
    origin,
    sendMail: async (email, url) => {
      mailUrl = url;
    },
    apiFetch: async (url, options) => {
      if (!available) throw Error('offline');
      if (denial) return Response.json(denial, { status: 403 });
      let body;
      if (url.endsWith('/verifytoken'))
        body = { status: JSON.parse(options.body).token === gameToken ? 'ok' : 'invalid' };
      else if (url.includes('/players/')) body = {
        tag: '#PPP', role, clan: role ? { tag: '#QQQ' } : undefined, attackWins: 24, donations: 0,
        heroes: [{ village: 'home', name: 'Hero', level: 8, maxLevel: 10 }, { village: 'builderBase' }],
      };
      else body = { tag: '#QQQ', name: 'Clan test', memberList: [{ tag: '#PPP', role }] };
      return { ok: true, json: async () => body };
    },
  });
  const app = express();
  app.use('/api/auth', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/auth/';
  let cookie = '';
  async function call(path, body, method = 'POST', customOrigin = origin) {
    const r = await fetch(base + path, {
      method: body === undefined ? 'GET' : method,
      headers: { Origin: customOrigin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const c = r.headers.get('set-cookie');
    if (c) cookie = c.split(';')[0];
    return { status: r.status, body: await r.json(), cookie: c };
  }
  try {
    assert.equal((await call('clan')).status, 401);
    assert.equal((await call('register', { email: 'leader@example.com', password: 'short' })).status, 400);
    const reg = await call('register', { email: 'leader@example.com', password: 'correct horse battery' });
    assert.equal(reg.status, 201);
    assert.match(reg.cookie, /HttpOnly/i);
    assert.match(reg.cookie, /SameSite=Strict/i);
    assert.equal(reg.body.user.emailVerified, false);
    assert.equal('password' in reg.body.user, false);
    assert.equal((await call('link-player', { tag: '#PPP', token: 'valid' })).status, 403);
    assert.equal(
      (
        await call('verify-email', {
          token: new URLSearchParams(new URL(mailUrl).hash.slice(1)).get('verifyEmail'),
        })
      ).status,
      200,
    );
    const warn = t.mock.method(console, 'warn', () => {});
    denial = { reason: 'accessDenied.invalidIp', message: 'IP 192.0.2.15, private detail' };
    const denied = await call('link-player', { tag: '#PPP', token: 'valid' });
    assert.equal(denied.status, 503);
    assert.match(denied.body.error, /IP de salida del servidor/);
    assert.doesNotMatch(denied.body.error, /192\.0\.2\.15|private detail/);
    assert.deepEqual(warn.mock.calls[0].arguments, ['Supercell: IP de salida no autorizada:', '192.0.2.15']);
    denial = { reason: 'accessDenied' };
    const deniedKey = await call('link-player', { tag: '#PPP', token: 'valid' });
    assert.equal(deniedKey.status, 503);
    assert.match(deniedKey.body.error, /clave del servidor/);
    assert.equal((await db.one('SELECT player FROM users')).player, null);
    warn.mock.restore();
    denial = undefined;
    const wrongToken = await call('link-player', { tag: '#PPP', token: 'wrong' });
    assert.equal(wrongToken.status, 403);
    assert.match(wrongToken.body.error, /token del jugador/);
    role = null;
    const linked = await call('link-player', { tag: '#PPP', token: 'valid', role: 'leader', clan: '#QQQ' });
    assert.equal(linked.status, 200);
    assert.equal(linked.body.clan, null);
    assert.equal(linked.body.user.clanTag, null);
    const dashboard = (await call('dashboard')).body;
    assert.equal(dashboard.isLeader, false);
    assert.equal(dashboard.player.attackWins, 24);
    assert.equal(dashboard.player.donations, 0);
    assert.deepEqual(dashboard.player.heroes, [{ name: 'Hero', level: 8, maxLevel: 10 }]);
    assert.equal((await db.one('SELECT COUNT(*) AS n FROM usage_clans')).n, 0);
    assert.equal((await call('clan')).status, 403);
    role = 'coLeader';
    assert.equal((await call('dashboard')).body.role, 'coLeader');
    assert.equal((await call('clan')).status, 403);
    role = 'leader';
    assert.equal((await call('dashboard')).body.isLeader, true);
    assert.equal((await call('admin/usage')).status, 403);
    assert.equal((await db.one('SELECT COUNT(*) AS n FROM usage_clans')).n, 1);
    assert.equal((await call('clan', { note: 'Plan de guerra' }, 'PUT')).status, 200);
    assert.equal((await call('clan')).body.note, 'Plan de guerra');
    available = false;
    assert.equal((await call('clan', { note: 'No guardar' }, 'PUT')).status, 503);
    available = true;
    role = 'member';
    assert.equal((await call('clan', { note: 'No guardar' }, 'PUT')).status, 403);
    assert.equal((await db.one('SELECT note FROM settings')).note, 'Plan de guerra');
    role = 'leader';
    assert.equal((await call('clan', { note: 'CSRF' }, 'PUT', 'https://other.example')).status, 403);
    const stored = await db.one('SELECT * FROM users');
    assert.notEqual(stored.password, 'correct horse battery');
    assert.equal('token' in stored, false);
    const oldCookie = cookie;
    assert.equal((await call('logout', {})).status, 200);
    cookie = oldCookie;
    assert.equal((await call('clan')).status, 401);
    assert.equal((await call('login', { email: 'leader@example.com', password: 'incorrect' })).status, 401);
    assert.equal(
      (await call('login', { email: 'leader@example.com', password: 'correct horse battery' })).status,
      200,
    );
    // Otra cuenta verificada no puede apropiarse del mismo jugador.
    cookie = '';
    await call('register', { email: 'other@example.com', password: 'another correct password' });
    await call('verify-email', { token: new URLSearchParams(new URL(mailUrl).hash.slice(1)).get('verifyEmail') });
    assert.equal((await call('link-player', { tag: '#PPP', token: 'valid' })).status, 409);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await db.close();
    if (old === undefined) delete process.env.COC_API_TOKEN;
    else process.env.COC_API_TOKEN = old;
  }
});
