import { testDatabase } from './database/testing.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import express from 'express';
import { createCommunity, layoutLink } from './community.js';
import { createAuth } from './auth.js';
import { createVillage, planVillage } from './village.js';

const clan = {
  tag: '#QQQ',
  members: 2,
  memberList: [
    { tag: '#PPP', name: 'Ada', role: 'leader', donations: 180 },
    { tag: '#YYY', name: 'Leo', donations: 20 },
  ],
};
const day = 86400000;
async function database(t) {
  const db = await testDatabase();
  t.after(async () => await db.close());
  await db.run(
    "INSERT INTO users(id,email,password,verified) VALUES(1,'user@example.org','test',1),(2,'other@example.org','test',1)",
  );
  return db;
}
test('reputación suma cambios, reinicios y guerras sin duplicar. La salida corta la antigüedad', async (t) => {
  let time = Date.now();
  const db = await database(t);
  const history = { query: () => ({ members: [{ tag: '#PPP', attacks: 3, triples: 2 }] }) };
  const s = createCommunity({ db, history, now: () => time });
  const snapshot = structuredClone(clan);
  assert.equal((await s.ranking(snapshot))[0].points, 13);
  assert.equal((await s.ranking(snapshot))[0].points, 13);
  time += 3 * day;
  snapshot.memberList[0].donations = 250;
  assert.equal((await s.ranking(snapshot))[0].points, 17);
  snapshot.memberList[0].donations = 60;
  assert.equal((await s.ranking(snapshot))[0].donated, 310);
  assert.equal((await s.ranking(snapshot))[0].points, 18);
  assert.equal(await s.observe({ ...clan, memberList: [clan.memberList[1]] }), false);
  assert.equal((await s.ranking(snapshot))[0].days, 3);
  await s.observe({ ...clan, members: 1, memberList: [clan.memberList[1]] });
  assert.equal((await s.ranking(snapshot))[0].days, 0);
  assert.equal((await s.ranking(snapshot))[0].donated, 310);
  assert.equal((await s.ranking({ ...clan, tag: '#GGG' }))[0].donated, 180);
});
test('biblioteca valida origen, nivel y duplicados. Los borrados respetan el clan', async (t) => {
  const s = createCommunity({ db: await database(t) });
  const b = {
    title: 'Muralla',
    th: 14,
    kind: 'CWL',
    url: 'https://link.clashofclans.com/en?action=OpenLayout&id=TH14%3AHV%3A123',
  };
  for (const url of [
    'javascript:alert(1)',
    b.url.replace('.com', '.com.ejemplo.org'),
    b.url.replace('OpenLayout', 'OpenPlayerProfile'),
  ])
    assert.throws(() => layoutLink(url, 14));
  await assert.rejects(async () => await s.saveBase('#QQQ', { ...b, th: 11 }));
  await s.saveBase('#QQQ', b);
  await assert.rejects(async () => await s.saveBase('#QQQ', { ...b, url: b.url.replace('/en', '/es') }), {
    status: 409,
  });
  assert.equal((await s.list('#GGG')).bases.length, 0);
  await assert.rejects(async () => await s.removeBase('#GGG', (await s.list('#QQQ')).bases[0].id));
  await s.removeBase('#QQQ', (await s.list('#QQQ')).bases[0].id);
  assert.equal((await s.list('#QQQ')).bases.length, 0);
});
test('sorteo conserva participantes y premio. Rechaza listas obsoletas, doble sorteo y entregas ajenas', async (t) => {
  const s = createCommunity({ db: await database(t) });
  const pool = await s.ranking(clan);
  const draw = { minimum: 1, title: 'Abril', tags: ['#PPP'] };
  await assert.rejects(async () => await s.draw(clan.tag, pool, { ...draw, tags: ['#YYY'] }), { status: 409 });
  await assert.rejects(async () => await s.draw(clan.tag, pool, { ...draw, minimum: 999 }));
  await s.draw(clan.tag, pool, draw);
  await assert.rejects(async () => await s.draw(clan.tag, pool, { ...draw, title: ' abril ' }), { status: 409 });
  const [record] = (await s.list(clan.tag)).draws;
  assert.equal(record.winner, '#PPP');
  assert.equal(record.participants.length, 1);
  await assert.rejects(async () => await s.delivered('#GGG', record.id));
  await s.delivered(clan.tag, record.id);
  assert.ok((await s.list(clan.tag)).draws[0].delivered);
  await assert.rejects(async () => await s.delivered(clan.tag, record.id));
});
const start = 1780000000000;
const data = {
  tag: '#PPP',
  timestamp: start / 1000,
  buildings: [
    { data: 1000001, lvl: 12 },
    { data: 1000007, lvl: 9 },
    { data: 1000000, lvl: 6, cnt: 2 },
    { data: 1000009, lvl: 8, timer: 100 },
    { data: 1000009, lvl: 8, timer: 100 },
    { data: 1000011, lvl: 6, timer: 5 },
    { data: 99999999, lvl: 1, timer: 100 },
  ],
  units: [
    { data: 4000000, lvl: 3 },
    { data: 4000003, lvl: 4, timer: 200 },
  ],
  heroes: [{ data: 28000000, lvl: 20 }],
  buildings2: [{ data: 1000036, lvl: 3, timer: 60 }],
  secret: 'SHOULD_NOT_PERSIST',
};
const th19 = {
  tag: '#PPP',
  timestamp: start / 1000,
  buildings: [
    { data: 1000001, lvl: 19 },
    { data: 1000107, lvl: 1, timer: 3600 },
    { data: 1000107, lvl: 0, timer: 7200 },
    { data: 1000108, lvl: 1, timer: 1800 },
  ],
};
test('TH19 conserva ambas torres pinchudas y calcula los horarios desde la exportación', () => {
  const plan = planVillage(th19, '#PPP', start + 30000);
  assert.deepEqual(plan.timers, [
    { kind: 'Constructor', name: 'Torre pinchuda', due: start + 3600000 },
    { kind: 'Constructor', name: 'Torre pinchuda', due: start + 7200000 },
    { kind: 'Constructor', name: 'Torre pirotécnica', due: start + 1800000 },
  ]);
  assert.equal(plan.unknown, 0);
  assert.equal(plan.unnamed, 0);
  assert.equal(plan.choices.length, 0);
  const idle = planVillage({ ...th19, buildings: [th19.buildings[0], { data: 1000107, lvl: 1 }] }, '#PPP', start);
  assert.equal(idle.choices[0].next, 2);
  assert.equal(idle.choices[0].name, 'Torre pinchuda');
});

test('conserva el horario de un edificio nuevo sin inventar nombre, nivel ni temporizadores ambiguos', () => {
  const input = {
    ...th19,
    buildings: [
      th19.buildings[0],
      { data: 1999999, timer: 200 },
      { data: 1999998, timer: 200, cnt: 2 },
      { data: 1999997, timer: 5 },
      { data: 1000010, timer: 200 },
      { data: 4000000, timer: 200 },
    ],
    buildings2: [{ data: 1999996, timer: 100 }],
  };
  const plan = planVillage(input, '#PPP', start + 10000);
  assert.deepEqual(plan.timers, [{ kind: 'Constructor', name: 'Edificio #1999999', due: start + 200000 }]);
  assert.equal(plan.unknown, 3);
  assert.equal(plan.unnamed, 1);
  assert.equal(plan.expired, 1);
  assert.equal(plan.choices.length, 0);
});

test('recupera una exportación antigua incompleta una sola vez sin duplicar alertas ni borrar las manuales', async (t) => {
  const db = await database(t);
  const v = createVillage({ db, now: () => start + 10000 });
  const user = { id: 1, player: '#PPP' };
  await db.run(
    'INSERT INTO villages(user,summary) VALUES(?,?)',
    1,
    JSON.stringify({ at: start, th: 19, unknown: 3, expired: 0, choices: [] }),
  );
  await v.manual(1, { kind: 'Laboratorio', name: 'Rayo', due: start + 50000 });
  await assert.rejects(v.sync(user, { ...th19, timestamp: th19.timestamp - 1 }), { status: 409 });
  await v.sync(user, th19);
  const saved = await v.list(1);
  assert.equal(saved.alerts.filter((a) => a.name === 'Torre pinchuda').length, 2);
  assert.equal(saved.alerts[0].name, 'Rayo');
  assert.equal(saved.plan.unknown, 0);
  await assert.rejects(v.sync(user, th19), { status: 409 });
  assert.deepEqual(await v.list(1), saved);
});

test('plan respeta fecha de exportación, objetos iguales, nivel de laboratorio y salón, excluye segunda aldea', () => {
  const plan = planVillage(data, '#PPP', start + 10000);
  assert.equal(plan.th, 12);
  assert.equal(plan.expired, 1);
  assert.equal(plan.unknown, 1);
  assert.equal(plan.timers.length, 3);
  assert.equal(plan.timers[0].due, start + 100000);
  assert.equal(plan.timers.filter((t) => t.kind === 'Laboratorio').length, 1);
  assert.ok(plan.choices.some((c) => c.id === 1000000 && c.next === 7 && c.count === 2));
  assert.ok(plan.choices.some((c) => c.id === 4000000));
  assert.ok(!plan.choices.some((c) => c.id === 28000000 || c.id === 1000009 || c.id === 4000003));
  assert.throws(() => planVillage(data, '#YYY', start));
  assert.throws(() => planVillage({ ...data, timestamp: Date.now() }, '#PPP', start));
  assert.throws(() => planVillage({ ...data, buildings: [] }, '#PPP', start));
});
test('importar reemplaza solo alertas de ese JSON y no guarda el original ni permite retroceder', async (t) => {
  const db = await database(t);
  const v = createVillage({ db, now: () => start + 10000 });
  const user = { id: 1, player: '#PPP' };
  await v.manual(1, { kind: 'Laboratorio', name: 'Rayo', due: start + 50000 });
  await v.sync(user, data);
  assert.equal((await v.list(1)).alerts.length, 4);
  assert.ok(!(await db.one('SELECT summary FROM villages')).summary.includes(data.secret));
  assert.equal((await v.list(2)).alerts.length, 0);
  await assert.rejects(async () => await v.remove(2, (await v.list(1)).alerts[0].id));
  await assert.rejects(async () => await v.sync(user, data), { status: 409 });
  await assert.rejects(async () => await v.sync(user, { ...data, timestamp: data.timestamp - 1 }), {
    status: 409,
  });
  await v.sync(user, { ...data, timestamp: data.timestamp + 1, units: [] });
  assert.equal((await v.list(1)).alerts.length, 3);
  assert.equal((await v.list(1)).alerts[0].name, 'Rayo');
});
test('colección por aldea, cantidades, registros desconocidos y listas parciales', () => {
  const input = { ...data, decos: [{ data: 18000001, cnt: 3 }, { data: 18000001, extra: 'privado' }],
    obstacles: [], obstacles2: [{ data: 8999999, cnt: 2 }] };
  assert.deepEqual(planVillage(input, '#PPP', start).collection,
    { decos: { 18000001: 4 }, obstacles: {}, obstacles2: { 8999999: 2 } });
  for (const decos of [null, {}, [null], [{ data: 1, cnt: -1 }], [{ data: 1, cnt: 1.5 }], [{ data: 'abc' }]])
    assert.throws(() => planVillage({ ...data, decos }, '#PPP', start));
});
test('omite restos de batalla y conserva los objetos de 2026 y la lápida de Halloween', () => {
  const input = { ...data,
    decos: [{ data: 18000241 }, { data: 18000251 }],
    obstacles: [{ data: 8000009, cnt: 53 }, { data: 8000114, cnt: 27 }, { data: 8000140, cnt: 4 },
      { data: 8000022 }, { data: 8000023 }, { data: 8000031 }],
    obstacles2: [{ data: 8000048 }],
  };
  assert.deepEqual(planVillage(input, '#PPP', start).collection, {
    decos: { 18000241: 1, 18000251: 1 }, obstacles: { 8000140: 4, 8000031: 1 }, obstacles2: {},
  });
});
test('una exportación anterior al álbum puede completar la colección sin alterar avisos', async (t) => {
  const db = await database(t);
  const v = createVillage({ db, now: () => start + 10000 });
  const user = { id: 1, player: '#PPP' };
  await v.sync(user, data);
  const { plan, alerts } = await v.list(1);
  delete plan.collection;
  await db.run('UPDATE villages SET summary=? WHERE user=?', JSON.stringify(plan), user.id);
  const input = { ...data, decos2: [{ data: 18000038, cnt: 2 }] };
  await v.sync(user, input);
  const updated = await v.list(1);
  assert.deepEqual(updated.alerts, alerts);
  assert.deepEqual(updated.plan, { ...plan, collection: { decos2: { 18000038: 2 } } });
  assert.equal((await v.list(2)).plan, null);
  await assert.rejects(v.sync(user, input), { status: 409 });
  await v.sync(user, { ...input, timestamp: input.timestamp + 1, decos2: [] });
  assert.deepEqual((await v.list(1)).plan.collection, { decos2: {} });
});
test('alertas sin navegador, solo con consentimiento, por usuario y sin duplicados concurrentes', async (t) => {
  const db = await database(t);
  let time = start;
  const sent = [];
  const v = createVillage({
    db,
    now: () => time,
    deliver: async (mail) => {
      sent.push(mail);
      return { delivery: 'sent' };
    },
  });
  for (const id of [1, 2]) await v.manual(id, { kind: 'Laboratorio', name: '<b>Rayo', due: start + 60000 });
  await v.configure(1, true);
  await v.tick();
  assert.equal(sent.length, 0);
  time += 60000;
  await Promise.all([v.tick(), v.tick()]);
  await v.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'user@example.org');
  assert.ok(!sent[0].html.includes('<b>'));
  assert.equal((await v.list(1)).alerts[0].status, 'sent');
  assert.equal((await v.list(2)).alerts[0].status, 'silent');
});
test('correo fallido tiene reintentos limitados y conserva el identificador', async (t) => {
  const db = await database(t);
  let time = start;
  const keys = [];
  const v = createVillage({
    db,
    now: () => time,
    deliver: async (m) => {
      keys.push(m.idempotencyKey);
      throw Error('offline');
    },
  });
  await v.configure(1, true);
  await v.manual(1, { kind: 'Constructor', name: 'Reina', due: start + 1000 });
  for (let i = 0; i < 5; i++) {
    time += 300000;
    await v.tick();
  }
  assert.equal(keys.length, 3);
  assert.equal(new Set(keys).size, 1);
  assert.equal((await v.list(1)).alerts[0].status, 'failed');
});
test('API de herramientas exige sesión, origen y liderazgo actual. Solo la importación admite un JSON grande', async (t) => {
  const old = process.env.COC_API_TOKEN;
  process.env.COC_API_TOKEN = 'only-test';
  const origin = 'http://127.0.0.1:5173';
  let role = 'leader';
  const auth = createAuth({
    db: await testDatabase(),
    origin,
    apiFetch: async (url) => ({
      ok: true,
      json: async () => (url.includes('/players/') ? { tag: '#PPP', role, clan: { tag: clan.tag } } : clan),
    }),
  });
  const app = express();
  app.use('/api/auth', auth.router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    server.close();
    await auth.db.close();
    if (old === undefined) delete process.env.COC_API_TOKEN;
    else process.env.COC_API_TOKEN = old;
  });
  await auth.db.run("INSERT INTO users VALUES(1,'test@example.org','x',1,'#PPP','#QQQ')");
  await auth.db.run(
    'INSERT INTO sessions VALUES(?,1,?)',
    createHash('sha256').update('test').digest('hex'),
    Date.now() + 60000,
  );
  const url = 'http://127.0.0.1:' + server.address().port + '/api/auth/tools/';
  const get = (path, body, site = origin) =>
    fetch(url + path, {
      method: body ? 'POST' : 'GET',
      headers: { Cookie: 'cc_session=test', Origin: site, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  assert.equal((await fetch(url + '%23QQQ')).status, 401);
  assert.equal((await get('%23GGG')).status, 409);
  assert.equal((await (await get('%23QQQ')).json()).ranking.length, 2);
  const big = { ...data, timestamp: Math.floor(Date.now() / 1000), extra: 'a'.repeat(9000) };
  assert.equal((await get('%23QQQ/village/import', big, 'http://evil.example')).status, 403);
  assert.equal((await get('%23QQQ/village/import', big)).status, 200);
  assert.equal((await get('%23QQQ/bases', big)).status, 413);
  role = 'coLeader';
  assert.equal((await get('%23QQQ/village')).status, 200);
  const memberView = await (await get('%23QQQ')).json();
  assert.equal(memberView.isLeader, false);
  assert.equal(memberView.ranking.length, 2);
  assert.equal((await get('%23QQQ/bases', { isLeader: true })).status, 403);
  assert.equal((await get('%23QQQ/draws', {})).status, 403);
});
