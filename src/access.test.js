import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import { createAuth } from './auth.js';
import { testDatabase } from './database/testing.js';

test('cada aldea gestiona sus propias alertas y solo el líder administra el clan', async (t) => {
  const db = await testDatabase();
  const previous = process.env.COC_API_TOKEN;
  process.env.COC_API_TOKEN = 'test';
  const origin = 'http://127.0.0.1:5173';
  const members = [
    { tag: '#PPP', name: 'Ada', role: 'leader' },
    { tag: '#YYY', name: 'Leo', role: 'member' },
  ];
  let roster = members;
  const { router } = createAuth({
    db,
    origin,
    apiFetch: async (url) => {
      const player = members.find((m) => url.includes(encodeURIComponent(m.tag)));
      return {
        ok: true,
        json: async () =>
          url.endsWith('/verifytoken')
            ? { status: 'ok' }
            : player
              ? { ...player, clan: { tag: '#QQQ' } }
              : { tag: '#QQQ', name: 'Clan', memberList: roster },
      };
    },
  });
  const app = express();
  app.use('/api/auth', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await db.close();
    if (previous === undefined) delete process.env.COC_API_TOKEN;
    else process.env.COC_API_TOKEN = previous;
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/auth/';
  for (const id of [1, 2]) {
    await db.run("INSERT INTO users(id,email,password,verified) VALUES(?,?,'unused',1)", id, id + '@example.org');
    await db.run(
      'INSERT INTO sessions VALUES(?,?,?)',
      createHash('sha256')
        .update('cookie' + id)
        .digest('hex'),
      id,
      Date.now() + 60000,
    );
  }
  async function call(id, path, method = 'GET', body) {
    const res = await fetch(url + path, {
      method,
      headers: { Origin: origin, Cookie: 'cc_session=cookie' + id, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }
  for (const id of [1, 2]) {
    const tag = members[id - 1].tag;
    assert.equal((await call(id, 'link-player', 'POST', { tag, token: 'test', role: 'leader' })).status, 200);
    assert.equal((await call(id, 'dashboard')).body.isLeader, id === 1);
  }
  const mine = await call(2, 'village/alerts', 'POST', {
    name: 'Rayo',
    kind: 'Laboratorio',
    due: Date.now() + 3600000,
    user: 1,
  });
  assert.equal(mine.body.alerts.length, 1);
  assert.deepEqual((await call(1, 'village')).body.alerts, []);
  assert.equal((await call(1, 'village/alerts/' + mine.body.alerts[0].id, 'DELETE')).status, 404);
  assert.equal(
    (
      await call(2, 'village/import', 'POST', {
        tag: '#PPP',
        timestamp: Math.floor(Date.now() / 1000),
        buildings: [{ data: 1000001, lvl: 12 }],
      })
    ).status,
    400,
  );
  const path = 'tools/%23QQQ';
  const added = await call(1, path + '/bases', 'POST', {
    title: 'Muralla',
    kind: 'CWL',
    th: 14,
    url: 'https://link.clashofclans.com/en?action=OpenLayout&id=TH14%3AHV%3A123',
  });
  assert.equal(added.status, 200);
  assert.equal(added.body.canAddBase, true);
  const base = added.body.bases[0];
  const prize = await call(1, path + '/draws', 'POST', {
    title: 'Pase',
    minimum: 0,
    tags: members.map((m) => m.tag),
  });
  assert.equal(prize.status, 200);
  const read = await call(2, path);
  assert.equal(read.body.isLeader, false);
  assert.equal(read.body.canAddBase, false);
  assert.equal(read.body.bases[0].id, base.id);
  assert.equal(read.body.draws.length, 1);
  for (const [method, route] of [
    ['POST', path + '/bases'],
    ['DELETE', path + '/bases/' + base.id],
    ['POST', path + '/draws'],
    ['PUT', path + '/draws/' + prize.body.draws[0].id],
    ['GET', 'reminders'],
    ['PUT', 'reminders/settings'],
    ['GET', 'clan'],
    ['PUT', 'clan'],
    ['POST', 'history/sync'],
  ]) {
    const response = await call(
      2,
      route,
      method,
      method === 'GET' ? undefined : { isLeader: true, role: 'leader' },
    );
    assert.equal(response.status, 403, method + ' ' + route);
  }
  const coRequest = { title: 'Colíder', minimum: 0, tags: members.map((m) => m.tag) };
  const coBase = {
    title: 'Anillo',
    kind: 'Guerra',
    th: 15,
    url: 'https://link.clashofclans.com/en?action=OpenLayout&id=TH15%3AHV%3A456',
  };
  assert.equal((await call(2, path + '/feeders', 'PUT', { tags: [] })).status, 403);
  roster = [members[0], { ...members[1], role: 'coLeader' }];
  assert.equal((await call(2, path + '/bases', 'POST', coBase)).status, 403);
  assert.equal((await call(2, path + '/draws', 'POST', coRequest)).status, 403);
  members[1].role = 'coLeader';
  const coAccess = await call(2, path + '?prizes=1');
  assert.equal(coAccess.body.canDraw, true);
  assert.equal(coAccess.body.canAddBase, true);
  assert.equal(coAccess.body.isLeader, false);
  const saved = await call(2, path + '/bases', 'POST', coBase);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.canAddBase, true);
  const shared = (await call(1, path)).body.bases.find((item) => item.title === coBase.title);
  assert.ok(shared);
  assert.equal((await call(2, path + '/bases/' + shared.id, 'DELETE')).status, 403);
  assert.equal((await call(1, path + '/bases/' + shared.id, 'DELETE')).status, 200);
  assert.equal((await call(2, path + '/draws', 'POST', coRequest)).status, 200);
  assert.equal((await call(2, path + '/draws/' + prize.body.draws[0].id, 'PUT', {})).status, 403);
  assert.equal((await call(2, path + '/feeders', 'PUT', { tags: [] })).status, 403);
  assert.equal((await call(2, path + '/bases/' + base.id, 'DELETE', {})).status, 403);
  assert.equal((await call(2, 'clan')).status, 403);
  assert.equal((await call(1, path + '/feeders', 'PUT', { tags: ['#QQQ'] })).status, 400);
  members[1].role = 'member';
  assert.equal((await call(2, path + '/bases', 'POST', coBase)).status, 403);
  assert.equal((await call(2, path + '/draws', 'POST', { ...coRequest, title: 'Sin rol' })).status, 403);
  roster = members.slice(0, 1);
  assert.equal((await call(2, path)).status, 403);
  const partial = await call(2, 'dashboard');
  assert.equal(partial.body.data, null);
  assert.equal(partial.body.membershipPending, true);
  assert.equal((await call(2, 'village')).body.alerts.length, 1);
});
