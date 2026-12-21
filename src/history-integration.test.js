import { testDatabase } from './database/testing.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import express from 'express';
import { createAuth } from './auth.js';
import { createHistoryStore } from './history.js';
import { createHistoryCollector } from './history-collector.js';

const tag = '#PPP';
function war({ state = 'warEnded', endTime = '20261220T120000.000Z' } = {}) {
  return {
    state,
    endTime,
    teamSize: 1,
    attacksPerMember: 2,
    clan: {
      tag,
      name: 'Mi clan',
      stars: 3,
      attacks: 1,
      destructionPercentage: 100,
      members: [
        {
          tag: '#PYP',
          name: 'Líder',
          mapPosition: 1,
          attacks: [{ order: 1, attackerTag: '#PYP', defenderTag: '#QQY', stars: 3, destructionPercentage: 100 }],
        },
      ],
    },
    opponent: {
      tag: '#QQQ',
      name: 'Rival',
      stars: 2,
      destructionPercentage: 80,
      members: [{ tag: '#QQY', name: 'Defensor', mapPosition: 1 }],
    },
  };
}
async function fixture(t, { privateLog = false, groupMissing = false } = {}) {
  const history = createHistoryStore({ db: await testDatabase() });
  t.after(async () => await history.close());
  let requests = 0;
  const collector = createHistoryCollector({
    history,
    token: () => 'test-key',
    apiFetch: async (url, options) => {
      requests++;
      assert.equal(options.headers.Authorization, 'Bearer test-key');
      let data;
      if (url.includes('/leaguegroup')) {
        if (groupMissing) return { ok: false, status: 404 };
        data = { state: 'ended', season: '2026-12', clans: [{ tag }], rounds: [{ warTags: ['#CWL1'] }] };
      } else if (url.includes('/clanwarleagues/wars/')) data = war({ endTime: '20261219T120000.000Z' });
      else if (privateLog) return { ok: false, status: 403 };
      else if (url.includes('/warlog')) {
        const recent = war(),
          older = war({ endTime: '20261218T120000.000Z' });
        for (const w of [recent, older]) {
          delete w.clan.members;
          delete w.opponent.members;
          w.result = 'win';
        }
        data = {
          items: [
            recent,
            older,
            { endTime: '20261201T120000.000Z', clan: { tag }, opponent: { tag: null }, result: null },
          ],
        };
      } else data = war();
      return { ok: true, json: async () => data };
    },
  });
  t.after(() => collector.stop());
  return { history, collector, requests: () => requests };
}

test('sincroniza normal, resúmenes y CWL sin duplicar la guerra actual', async (t) => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.collector.sync(tag), f.collector.sync(tag)]);
  assert.deepEqual(a, b);
  assert.equal(f.requests(), 4);
  assert.equal(a.warnings.length, 0);
  const result = await f.history.query(tag);
  assert.equal(result.summary.total, 3);
  assert.equal(result.summary.detailed, 2);
  assert.equal(result.summary.summaries, 1);
  assert.equal(result.members[0].opportunities, 3);
  assert.deepEqual(await f.history.tracked(), [tag]);
  assert.ok(result.tracking.lastSync);
  const skipped = await f.collector.sync(tag, { force: true });
  assert.equal(skipped.skipped, true);
  assert.equal(f.requests(), 4);
});
test('un registro normal privado no impide guardar CWL y deja advertencias', async (t) => {
  const f = await fixture(t, { privateLog: true });
  const result = await f.collector.sync(tag);
  assert.equal(result.warnings.length, 2);
  assert.equal((await f.history.query(tag)).summary.total, 1);
  assert.equal((await f.history.query(tag)).wars[0].kind, 'cwl');
  assert.equal((await f.history.query(tag)).tracking.warnings.length, 2);
});
test('continúa consultando guerras CWL conocidas si el grupo ya no está disponible', async (t) => {
  const f = await fixture(t, { groupMissing: true });
  const unfinished = war({ state: 'inWar', endTime: new Date(Date.now() + 86400000).toISOString() });
  await f.history.saveSnapshot({
    clanTag: tag,
    kind: 'cwl',
    warTag: '#KNOWN',
    season: '2026-12',
    round: 4,
    war: unfinished,
  });
  await f.collector.sync(tag);
  const saved = await f.history.query(tag, { kind: 'cwl' });
  assert.equal(saved.wars.length, 1);
  assert.equal(saved.wars[0].coverage, 'final');
  assert.equal(saved.wars[0].round, 4);
});
test('no captura datos de demostración cuando falta el token del servidor', async (t) => {
  const history = createHistoryStore({ db: await testDatabase() });
  t.after(async () => await history.close());
  const collector = createHistoryCollector({
    history,
    token: () => '',
    apiFetch: async () => {
      throw Error('No debería consultar');
    },
  });
  const result = await collector.sync(tag);
  assert.equal(result.skipped, true);
  assert.equal((await history.query(tag)).summary.total, 0);
});
test('el recolector vuelve a iniciarse con los clanes guardados', async (t) => {
  const f = await fixture(t);
  await f.history.track(tag);
  f.collector.start();
  for (let i = 0; i < 30 && (await f.history.query(tag)).summary.total < 3; i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  f.collector.stop();
  assert.equal((await f.history.query(tag)).summary.total, 3);
});
test('el historial exige sesión, liderazgo y aislamiento por clan', async (t) => {
  const previous = process.env.COC_API_TOKEN;
  process.env.COC_API_TOKEN = 'test-only';
  t.after(() => {
    if (previous === undefined) delete process.env.COC_API_TOKEN;
    else process.env.COC_API_TOKEN = previous;
  });
  const history = createHistoryStore({ db: await testDatabase() });
  t.after(async () => await history.close());
  const own = await history.saveSnapshot({ clanTag: tag, kind: 'normal', war: war() });
  const otherWar = war();
  otherWar.clan.tag = '#GGG';
  const other = await history.saveSnapshot({ clanTag: '#GGG', kind: 'normal', war: otherWar });
  let leader = true,
    synced;
  const { router, db } = createAuth({
    db: history.db,
    historyStore: history,
    historyCollector: {
      sync: async (clan) => {
        synced = clan;
        return { saved: 1 };
      },
    },
    sendMail: async () => {},
    apiFetch: async (url) => ({
      ok: true,
      json: async () =>
        url.includes('/players/')
          ? { tag: '#PYP', role: leader ? 'leader' : 'member', clan: { tag } }
          : { tag, name: 'Mi clan', memberList: [{ tag: '#PYP', role: 'leader' }] },
    }),
  });
  await db.run(
    'INSERT INTO users(id,email,password,verified,player,clan) VALUES(1,?,?,?,?,?)',
    'test@example.com',
    'unused',
    1,
    '#PYP',
    tag,
  );
  const cookie = 'test-cookie';
  await db.run(
    'INSERT INTO sessions VALUES(?,?,?)',
    createHash('sha256').update(cookie).digest('hex'),
    1,
    Date.now() + 60000,
  );
  const app = express();
  app.use('/api/auth', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  async function get(path, { loggedIn = true, post = false } = {}) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/auth/' + path, {
      method: post ? 'POST' : 'GET',
      headers: {
        Origin: 'http://127.0.0.1:5173',
        Cookie: loggedIn ? 'cc_session=' + cookie : '',
        'Content-Type': 'application/json',
      },
      body: post ? JSON.stringify({ clanTag: '#GGG' }) : undefined,
    });
    return { status: response.status, body: await response.json() };
  }
  assert.equal((await get('history', { loggedIn: false })).status, 401);
  const list = await get('history?clanTag=%23GGG');
  assert.equal(list.status, 200);
  assert.equal(list.body.summary.total, 1);
  assert.equal(list.body.wars[0].id, own.id);
  assert.equal((await get('history/' + other.id)).status, 404);
  assert.equal((await get('history/' + own.id)).body.analysis.attacks.length, 1);
  assert.equal((await get('history/members/%23PYP')).body.wars.length, 1);
  assert.equal((await get('history?from=2026-02-30')).status, 400);
  await get('history/sync', { post: true });
  assert.equal(synced, tag);
  leader = false;
  assert.equal((await get('history')).status, 200);
  assert.equal((await get('history/sync', { post: true })).status, 403);
});
