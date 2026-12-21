import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDatabase } from './database/testing.js';
import { createHistoryStore } from './history.js';
import { recoverWars, verifiedArchiveWar } from './war-archive.js';
import { createHistoryCollector } from './history-collector.js';

const clanTag = '#QQQ';
const summary = {
  state: 'warEnded',
  result: 'win',
  endTime: '20261220T165552.000Z',
  teamSize: 1,
  attacksPerMember: 2,
  clan: { tag: clanTag, name: 'Clan', attacks: 1, stars: 3, destructionPercentage: 100 },
  opponent: { tag: '#PPP', name: 'Rival', stars: 2, destructionPercentage: 80 },
};
const archived = {
  ...summary,
  endTime: '20261220T165551.000Z',
  clan: {
    ...summary.clan,
    members: [
      {
        tag: '#PYP',
        name: 'Ada',
        attacks: [{ attackerTag: '#PYP', defenderTag: '#QYQ', order: 1, stars: 3, destructionPercentage: 100 }],
      },
    ],
  },
  opponent: { ...summary.opponent, members: [{ tag: '#QYQ', name: 'Defensor' }] },
};

test('archivo: exige rival, fecha, ataques y marcador verificables y reconoce ambos lados', () => {
  assert.ok(verifiedArchiveWar(summary, { ...archived, opponent: archived.clan, clan: archived.opponent }));
  for (const broken of [
    { ...archived, endTime: '20261219T165551.000Z' },
    { ...archived, state: 'inWar' },
    { ...archived, opponent: { ...archived.opponent, tag: '#GGG' } },
    { ...archived, clan: { ...archived.clan, stars: 2 } },
    { ...archived, clan: { ...archived.clan, members: [{ tag: '#PYP', name: 'Ada' }] } },
    { ...archived, clan: { ...archived.clan, destructionPercentage: 99 } },
  ])
    assert.equal(verifiedArchiveWar(summary, broken), null);
  const mismatch = structuredClone(archived);
  mismatch.clan.members[0].attacks[0].stars = 1;
  assert.equal(verifiedArchiveWar(summary, mismatch), null);
});

test('archivo: enriquece el resumen sin duplicar la guerra ni enviar la clave del servidor', async (t) => {
  const history = createHistoryStore({ db: await testDatabase() });
  t.after(() => history.close());
  const first = await history.saveSnapshot({ kind: 'normal', clanTag, war: summary, summary: true });
  const archiveFetch = async (url, options) => {
    assert.equal(options.headers, undefined);
    assert.ok(url.startsWith('https://api.clashk.ing/v2/clan/%23QQQ/wars'));
    return { ok: true, json: async () => ({ items: [archived] }) };
  };
  const collector = createHistoryCollector({
    history,
    token: () => 'test',
    archiveFetch,
    apiFetch: async (url) => {
      if (url.includes('/warlog')) return { ok: true, json: async () => ({ items: [summary] }) };
      return { ok: false, status: 404 };
    },
  });
  await collector.sync(clanTag);
  const final = await history.detail(clanTag, first.id);
  assert.equal(final.coverage, 'final');
  assert.equal(final.data.detailSource, 'ClashKing');
  assert.equal(final.analysis.attacks.length, 1);
  assert.equal(await recoverWars(history, clanTag, archiveFetch), 0);
  await history.saveSnapshot({ kind: 'normal', clanTag, war: archived });
  await history.saveSnapshot({ kind: 'normal', clanTag, war: summary, summary: true });
  const result = await history.query(clanTag);
  assert.equal(result.summary.total, 1);
  assert.equal(result.members[0].stars, 3);
});

test('un registro privado no dispara consultas a terceros', async (t) => {
  const history = createHistoryStore({ db: await testDatabase() });
  t.after(() => history.close());
  await history.saveSnapshot({ kind: 'normal', clanTag, war: summary, summary: true });
  let calls = 0;
  const collector = createHistoryCollector({
    history,
    token: () => 'test',
    archiveFetch: async () => {
      calls++;
    },
    apiFetch: async () => ({ ok: false, status: 403 }),
  });
  await collector.sync(clanTag);
  assert.equal(calls, 0);
});
