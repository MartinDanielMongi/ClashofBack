import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistoryStore } from './history.js';
import { createHistoryCollector } from './history-collector.js';
import { createCommunity } from './community.js';
import { testDatabase } from './database/testing.js';
import { loadCwl } from './cwl.js';

const tag = '#PPP';
function summary(day) {
  return {
    clan: { tag, stars: 3 }, opponent: { tag: '#QQQ', stars: 2 }, result: 'win',
    endTime: new Date(Date.UTC(2026, 0, day)).toISOString(),
  };
}

async function fixture(t) {
  const db = await testDatabase();
  t.after(() => db.close());
  const writes = [];
  const transaction = db.transaction;
  db.transaction = (work, options) => transaction((tx) => work({
    ...tx, run(sql, ...params) {
      writes.push(sql);
      return tx.run(sql, ...params);
    },
  }), options);
  return { db, writes, history: createHistoryStore({ db }) };
}

test('retoma tras un error, persiste el avance y solo guarda resultados nuevos o corregidos', async (t) => {
  const { history, writes, db } = await fixture(t);
  const entries = Array.from({ length: 52 }, (_, i) => summary(52 - i));
  const limits = [];
  let fail = true;
  const apiFetch = async (url) => {
    if (!url.includes('/warlog')) return Response.json({ state: 'notInWar' });
    const params = new URL(url).searchParams;
    const start = Number(params.get('after')), limit = Number(params.get('limit'));
    limits.push(limit);
    if (start && fail) return new Response(null, { status: 429 });
    const after = start + limit < entries.length ? String(start + limit) : undefined;
    return Response.json({ items: entries.slice(start, start + limit), paging: { cursors: { after } } });
  };
  const sync = () => createHistoryCollector({ history, apiFetch, token: () => 'test' }).sync(tag);
  assert.equal((await sync()).warnings.length, 1);
  assert.deepEqual(await history.recentLog(tag), []);
  fail = false;
  assert.equal((await sync()).saved, 2);
  assert.deepEqual(limits, [50, 50, 50, 50]);
  limits.length = writes.length = 0;
  assert.equal((await sync()).saved, 0);
  assert.deepEqual(limits, [10]);
  assert.equal(writes.length, 0);
  entries[1].clan.stars = 4;
  entries.unshift(summary(53));
  assert.equal((await sync()).saved, 2);
  entries.unshift(...Array.from({ length: 12 }, (_, i) => summary(65 - i)));
  assert.equal((await sync()).saved, 12);
  assert.deepEqual(limits, [10, 10, 10, 50]);
  assert.equal((await db.one('SELECT COUNT(*) n FROM history_wars')).n, 65);
});

test('CWL reutiliza solo rondas completas de la temporada y del clan solicitado', async (t) => {
  const { history, writes } = await fixture(t);
  const season = '2026-01';
  const group = { season, clans: [{ tag }], rounds: [{ warTags: ['#A', '#B'] }, { warTags: ['#C'] }] };
  const war = { ...summary(5), teamSize: 1, state: 'warEnded' };
  for (const side of [war.clan, war.opponent]) {
    side.attacks = 0;
    side.members = [{ tag: side.tag + 'P', name: 'Jugador' }];
  }
  await history.saveSnapshot({ clanTag: tag, kind: 'cwl', warTag: '#A', round: 1, season, war });
  const incomplete = structuredClone(war);
  incomplete.opponent.attacks = 1;
  await history.saveSnapshot({ clanTag: tag, kind: 'cwl', warTag: '#C', round: 2, season, war: incomplete });
  assert.equal((await history.finalRounds(tag, '2026-02')).size, 0);
  assert.equal((await history.finalRounds('#LLL', season)).size, 0);
  const calls = [];
  const result = await loadCwl(tag, async (path) => {
    calls.push(path);
    return path.endsWith('leaguegroup') ? group : war;
  }, history.finalRounds);
  assert.deepEqual(calls, ['clans/%23PPP/currentwar/leaguegroup', 'clanwarleagues/wars/%23C']);
  assert.equal(result.rounds[0].data.clan.tag, tag);
  writes.length = 0;
  assert.equal(await history.saveLeague(tag, { ...result, mode: 'live' }), 1);
  assert.equal((await history.finalRounds(tag, season)).size, 2);
});

test('50 miembros, 100 ataques y 50 reputaciones usan un INSERT por tabla y la repetición no reescribe la guerra', async (t) => {
  const { history, db, writes } = await fixture(t);
  const members = Array.from({ length: 50 }, (_, i) => ({
    tag: '#P' + i, name: "O'Connor " + i, mapPosition: i + 1, donations: 20,
    attacks: [1, 2].map((n) => ({ order: i * 2 + n, defenderTag: '#Q' + i, stars: 2, destructionPercentage: 80 })),
  }));
  const war = { ...summary(5), teamSize: 50, state: 'inWar', clan: { tag, members, attacks: 100 } };
  const input = { clanTag: tag, kind: 'normal', war };
  const community = createCommunity({ db, history });
  await community.observe({ tag, memberList: members });
  await history.saveSnapshot(input);
  for (const [table, count] of [['history_members', 50], ['history_attacks', 100], ['reputation', 50]]) {
    assert.equal(writes.filter(sql => sql.startsWith('INSERT INTO ' + table)).length, 1);
    assert.equal((await db.one('SELECT COUNT(*) n FROM ' + table)).n, count);
  }
  writes.length = 0;
  assert.equal((await history.saveSnapshot(input)).saved, false);
  assert.equal(writes.length, 0);
  members[0].attacks[0].stars = 3;
  assert.ok((await history.saveSnapshot(input)).saved);
  assert.equal((await db.one('SELECT stars FROM history_attacks WHERE attack_order=1')).stars, 3);
  members[0].attacks[0].order = 2;
  await assert.rejects(history.saveSnapshot(input), { code: 'ER_DUP_ENTRY' });
  assert.equal((await db.one('SELECT COUNT(*) n FROM history_attacks')).n, 100);
  assert.equal((await db.one('SELECT stars FROM history_attacks WHERE attack_order=1')).stars, 3);
});
