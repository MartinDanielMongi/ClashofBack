import { testDatabase } from './database/testing.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import express from 'express';
import { createAuth } from './auth.js';

test('el panel usa el clan actual del jugador verificado y protege la sesión', async (t) => {
  const previous = process.env.COC_API_TOKEN;
  process.env.COC_API_TOKEN = 'test-only-key';
  let currentClan = '#QQQ',
    role = 'leader',
    rosterRole = 'leader',
    available = true;
  const paths = [];
  const { router, db } = createAuth({
    db: await testDatabase(),
    sendMail: async () => {},
    apiFetch: async (url, options) => {
      paths.push(url);
      assert.equal(options.headers.Authorization, 'Bearer test-only-key');
      if (!available) throw Error('offline');
      const data = url.includes('/players/')
        ? { tag: '#PPP', role, clan: currentClan ? { tag: currentClan } : undefined }
        : {
            tag: currentClan,
            name: 'Clan actual',
            members: 2,
            clanLevel: 12,
            clanPoints: 12000,
            warWins: 8,
            warLosses: 2,
            warTies: 0,
            memberList: [
              { tag: '#PPP', name: 'Líder', role: rosterRole, townHallLevel: 16, donations: 120, trophies: 3200 },
              { tag: '#YYY', name: 'Miembro', role: 'member', townHallLevel: 14, donations: 80, trophies: 2800 },
            ],
          };
      return { ok: true, json: async () => data };
    },
  });
  const app = express();
  app.use('/api/auth', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/auth/';
  const cookie = 'test-session';
  await db.run(
    'INSERT INTO users(id,email,password,verified,player,clan) VALUES(1,?,?,?,?,?)',
    'leader@example.com',
    'unused-in-this-test',
    1,
    '#PPP',
    '#OLD',
  );
  await db.run(
    'INSERT INTO sessions VALUES(?,?,?)',
    createHash('sha256').update(cookie).digest('hex'),
    1,
    Date.now() + 60000,
  );
  async function get(path, session = cookie) {
    const response = await fetch(base + path, { headers: session ? { Cookie: 'cc_session=' + session } : {} });
    return { status: response.status, body: await response.json() };
  }
  try {
    await t.test('sin sesión no se expone el panel', async () =>
      assert.equal((await get('dashboard', '')).status, 401),
    );
    await t.test('correo y jugador verificados son obligatorios', async () => {
      await db.run('UPDATE users SET verified=0 WHERE id=1');
      assert.equal((await get('dashboard')).status, 403);
      await db.run('UPDATE users SET verified=1,player=NULL WHERE id=1');
      assert.equal((await get('dashboard')).status, 403);
      assert.equal(paths.length, 0);
      await db.run('UPDATE users SET player=? WHERE id=1', '#PPP');
    });
    await t.test('el servidor resuelve el tag sin aceptar el del cliente ni el almacenado', async () => {
      const result = await get('dashboard?tag=%23OTHER');
      assert.equal(result.status, 200);
      assert.equal(result.body.mode, 'live');
      assert.equal(result.body.data.tag, '#QQQ');
      assert.equal(result.body.data.memberList.length, 2);
      assert.equal(result.body.analysis.totalDonations, 200);
      assert.equal(result.body.analysis.averageTownHall, 15);
      assert.equal(result.body.analysis.winRate, 80);
      assert.ok(paths[0].endsWith('/players/%23PPP'));
      assert.ok(paths[1].endsWith('/clans/%23QQQ'));
      assert.equal((await db.one('SELECT clan FROM users WHERE id=1')).clan, '#QQQ');
      assert.equal(JSON.stringify(result.body).includes('test-only-key'), false);
    });
    await t.test('una sesión restaurada abre el panel sin pedir un tag', async () => {
      assert.equal((await get('me')).body.user.playerTag, '#PPP');
      assert.equal((await get('dashboard')).body.data.tag, '#QQQ');
    });
    await t.test('si el jugador lidera otro clan, el panel refleja el cambio', async () => {
      currentClan = '#GGG';
      const result = await get('dashboard');
      assert.equal(result.body.data.tag, '#GGG');
      assert.equal((await db.one('SELECT clan FROM users WHERE id=1')).clan, '#GGG');
    });
    await t.test('perder el liderazgo conserva el acceso al panel y revoca la administración', async () => {
      role = 'coLeader';
      rosterRole = 'coLeader';
      const result = await get('dashboard');
      assert.equal(result.status, 200);
      assert.equal(result.body.isLeader, false);
      assert.equal(result.body.role, 'coLeader');
      assert.equal((await db.one('SELECT clan FROM users WHERE id=1')).clan, '#GGG');
      assert.equal((await get('clan')).status, 403);
      role = 'leader';
      rosterRole = 'member';
      assert.equal((await get('dashboard')).body.isLeader, false);
      assert.equal((await get('clan')).status, 403);
      rosterRole = 'leader';
      assert.equal((await get('dashboard')).body.isLeader, true);
    });
    await t.test('un jugador que sale del clan mantiene su aldea y pierde los datos compartidos', async () => {
      currentClan = null;
      role = null;
      const { body, status } = await get('dashboard');
      assert.equal(status, 200);
      assert.equal(body.data, null);
      assert.equal(body.player.tag, '#PPP');
      assert.equal(body.isLeader, false);
      assert.equal((await db.one('SELECT clan FROM users WHERE id=1')).clan, null);
      assert.equal((await get('village')).status, 200);
      for (const route of ['history', 'tools/%23GGG', 'clan', 'reminders'])
        assert.equal((await get(route)).status, 403);
    });
    await t.test('un fallo de Supercell no devuelve datos viejos ni demo', async () => {
      available = false;
      const result = await get('dashboard');
      assert.equal(result.status, 503);
      assert.equal(result.body.data, undefined);
      available = true;
    });
    await t.test('sesión vencida requiere iniciar sesión nuevamente', async () => {
      await db.run('UPDATE sessions SET expires=0');
      assert.equal((await get('dashboard')).status, 401);
      assert.equal((await get('me')).body.user, null);
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await db.close();
    if (previous === undefined) delete process.env.COC_API_TOKEN;
    else process.env.COC_API_TOKEN = previous;
  }
});
