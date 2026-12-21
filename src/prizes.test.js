import { feederRosters } from './feeders.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDatabase } from './database/testing.js';
import { createCommunity } from './community.js';
import { createHistoryStore } from './history.js';
import { seasonStart } from './prizes.js';

const reset = Date.UTC(2026, 10, 30, 5);
const tags = ['#PPP', '#YYY', '#GGG', '#RRR'];
const roster = (amounts, tag = '#QQQ') => ({
  tag,
  members: amounts.length,
  memberList: amounts.map((donations, i) => ({
    tag: tags[i],
    name: ['Ada', 'Beto', 'Cami', 'Dani'][i],
    donations,
  })),
});
function entry(method, board, top = 1) {
  const pool = board.entries.filter((m) => m.points >= (board.entries[top - 1]?.points ?? 1));
  return {
    title: 'Pase ' + method,
    method,
    top,
    tags: pool.map((m) => m.tag),
    scores: pool.map((m) => m.points),
    periodKey: JSON.stringify(board.period),
  };
}
async function fixture(t) {
  const db = await testDatabase();
  t.after(() => db.close());
  let at = reset - 60000;
  return { db, store: createCommunity({ db, now: () => at }), time: (value) => (at = value) };
}

test('donaciones: conserva el último conteo completo del ciclo, sin sumar capturas, otros clanes ni bajas', async (t) => {
  const { store, time } = await fixture(t);
  const c = roster([40, 40, 10, 999]);
  assert.equal(seasonStart(reset - 1), Date.UTC(2026, 10, 2, 5));
  assert.equal(seasonStart(reset), reset);
  await store.observe(roster([30, 10, 0, 10]));
  await store.observe(roster([333, 50, 99], '#CCC'));
  time(reset - 1000);
  await store.observe(c);
  time(reset - 500);
  await store.observe(roster([90, undefined, 83]));
  time(reset);
  const ranking = await store.ranking(roster([1, 2, 900]));
  const { donations: board } = await store.boards(c.tag, ranking);
  assert.equal(board.ready, true);
  assert.equal(board.period.observedAt, reset - 1000);
  assert.deepEqual(
    board.entries.map((x) => x.points),
    [40, 40, 10],
  );
  assert.deepEqual(
    board.entries.map((x) => x.tag),
    tags.slice(0, 3),
  );
  const input = entry('donations', board);
  await assert.rejects(store.draw(c.tag, ranking, { ...input, tags: ['#PPP'] }), { status: 409 });
  await assert.rejects(store.draw(c.tag, ranking, { ...input, scores: [30, 30] }), { status: 409 });
  await store.draw(c.tag, ranking, input);
  const [award] = (await store.list(c.tag)).draws;
  assert.equal(award.rules.top, 1);
  assert.equal(award.rules.method, 'donations');
  assert.equal(award.participants.length, 2);
  assert.ok(input.tags.includes(award.winner));
  time(reset + 56 * 86400000);
  assert.equal((await store.boards(c.tag, ranking)).donations.ready, false);
  await assert.rejects(store.draw(c.tag, ranking, input), { status: 409 });
});

async function recordWars(db) {
  const history = createHistoryStore({ db });
  for (let i = 1; i <= 8; i++) {
    const league = i === 5;
    const stars = i === 1 ? 3 : i === 2 ? 2 : 1;
    const attack = (order, attackerTag, stars) => ({
      order,
      attackerTag,
      defenderTag: '#CCP',
      stars,
      destructionPercentage: 90,
    });
    const attacks = league ? [attack(1, '#PPP', stars)] : [attack(1, '#PPP', stars), attack(2, '#PPP', 1)];
    const war = {
      state: i === 8 ? 'inWar' : 'warEnded',
      teamSize: 2,
      endTime: '2026110' + i + 'T200000.000Z',
      clan: {
        tag: '#QQQ',
        name: 'Clan',
        stars: 5,
        attacks: attacks.length + 1,
        members: [
          { name: 'Ada', tag: '#PPP', attacks },
          { name: 'Beto', tag: '#YYY', attacks: [attack(3, '#YYY', 2)] },
        ],
      },
      opponent: { tag: '#CCP', name: 'Rival ' + i, stars: 1, members: [] },
    };
    await history.saveSnapshot({
      clanTag: '#QQQ',
      kind: league ? 'cwl' : 'normal',
      warTag: league ? '#CWL' : null,
      war,
    });
  }
}
test('guerras: suma todos los ataques de las últimas 5 o 6 normales y CWL, sin sumar una guerra en curso', async (t) => {
  const { store, db } = await fixture(t);
  await recordWars(db);
  const c = roster([0, 0, 0]);
  const ranking = await store.ranking(c);
  const { stars5, stars6 } = await store.boards(c.tag, ranking);
  assert.deepEqual(
    stars5.entries.map((m) => [m.tag, m.points]),
    [
      ['#YYY', 10],
      ['#PPP', 9],
    ],
  );
  assert.deepEqual(
    stars6.entries.map((m) => m.points),
    [12, 12],
  );
  assert.equal(stars5.period.wars[0].opponent, 'Rival 7');
  assert.equal(stars6.period.wars[5].opponent, 'Rival 2');
  assert.equal((await store.boards('#CCC', ranking)).stars5.ready, false);
  const input = entry('stars5', stars5);
  await assert.rejects(store.draw(c.tag, ranking, { ...input, top: 0 }), { status: 400 });
  await assert.rejects(store.draw(c.tag, ranking, { ...input, method: 'all' }), { status: 400 });
  await assert.rejects(store.draw(c.tag, ranking, { ...input, periodKey: 'obsoleto' }), { status: 409 });
  await store.draw(c.tag, ranking, input);
  const [draw] = (await store.list(c.tag)).draws;
  assert.equal(draw.winner, '#YYY');
  assert.deepEqual(draw.rules.period, stars5.period);
  assert.equal(draw.participants[0].points, 10);
  await db.run("UPDATE history_wars SET coverage='summary' WHERE opponent_name='Rival 6'");
  const partial = (await store.boards(c.tag, ranking)).stars5;
  assert.equal(partial.ready, false);
  assert.equal(partial.period.complete, 4);
  await assert.rejects(store.draw(c.tag, ranking, { ...input, title: 'Otro' }), { status: 409 });
  assert.equal((await store.list(c.tag)).draws.length, 1);
});

test('selección libre: recuenta 7 guerras o una selección concreta, sin aceptar guerras ajenas ni repetidas', async (t) => {
  const { store, db } = await fixture(t);
  await recordWars(db);
  const c = roster([0, 0, 0]);
  const ranking = await store.ranking(c);
  const { wars } = await store.boards(c.tag, ranking);
  assert.equal(wars.length, 7);
  const input = {
    method: 'stars',
    top: 5,
    title: 'Libre',
    warIds: wars.map((w) => w.id),
    tags: ['#PPP', '#YYY'],
    scores: [16, 14],
  };
  await assert.rejects(store.draw(c.tag, ranking, { ...input, warIds: [] }), { status: 400 });
  await assert.rejects(store.draw(c.tag, ranking, { ...input, warIds: [...input.warIds, wars[0].id] }), {
    status: 409,
  });
  await assert.rejects(store.draw(c.tag, ranking, { ...input, warIds: [...input.warIds, 999999] }), {
    status: 409,
  });
  await assert.rejects(store.draw(c.tag, ranking, { ...input, scores: [10, 10] }), { status: 409 });
  await store.draw(c.tag, ranking, input);
  await store.draw(c.tag, ranking, {
    ...input,
    title: 'Dos guerras',
    warIds: [wars[0].id, wars[6].id],
    scores: [6, 4],
  });
  const { draws } = await store.list(c.tag);
  assert.equal(draws[0].rules.period.wars.length, 2);
  assert.equal(draws[0].participants[0].points, 6);
  assert.equal(draws[1].rules.period.wars.length, 7);
  assert.equal(draws[1].participants.length, 2);
});

test('selección manual por tag, incluso fuera del clan y con cero estrellas, sin duplicados ni invitados ajenos', async (t) => {
  const { store, db } = await fixture(t);
  await recordWars(db);
  const c = roster([10, 20, 30]);
  const ranking = (await store.ranking(c)).filter((m) => m.tag !== '#YYY');
  const { wars, stars5 } = await store.boards(c.tag, ranking);
  assert.equal(stars5.entries[0].name, 'Beto');
  assert.equal(stars5.entries[0].points, 10);
  const request = {
    manual: true,
    title: 'Cantera',
    method: 'stars',
    warIds: [wars[0].id],
    tags: ['#YYY'],
    scores: [2],
  };
  await assert.rejects(store.draw(c.tag, ranking, { ...request, tags: ['#GGG'], scores: [0] }), { status: 409 });
  await assert.rejects(store.draw(c.tag, ranking, { ...request, tags: ['#YYY', '#YYY'], scores: [2, 2] }), {
    status: 400,
  });
  await assert.rejects(store.draw(c.tag, ranking, { ...request, tags: [], scores: [] }), { status: 400 });
  await assert.rejects(store.draw(c.tag, ranking, { ...request, scores: [9] }), { status: 409 });
  await store.draw(c.tag, ranking, request);
  const [saved] = (await store.list(c.tag)).draws;
  assert.equal(saved.winner, '#YYY');
  assert.equal(saved.rules.manual, true);
  assert.deepEqual(saved.participants, [{ name: 'Beto', tag: '#YYY', points: 2 }]);
  await db.run("UPDATE history_attacks SET stars=0 WHERE war_id=? AND attacker_tag='#YYY'", wars[1].id);
  await store.draw(c.tag, ranking, { ...request, title: 'Cero estrellas', warIds: [wars[1].id], scores: [0] });
  assert.equal((await store.list(c.tag)).draws[0].winner, '#YYY');
});
test('las canteras se verifican, se guardan por clan y toleran cortes de la API al leer', async (t) => {
  const { db } = await fixture(t);
  const read = async (tag) => ({ tag: '#CCC', name: 'Cantera', members: 1, memberList: [{ tag: '#YYY' }] });
  await feederRosters(db, '#QQQ', read, ['#CCC']);
  assert.deepEqual(await feederRosters(db, '#QQQ', read), [{ tag: '#CCC', name: 'Cantera', players: ['#YYY'] }]);
  assert.deepEqual(await feederRosters(db, '#PPP', read), []);
  await assert.rejects(feederRosters(db, '#QQQ', read, ['#PPP']), { status: 503 });
  assert.equal(
    (
      await feederRosters(db, '#QQQ', async () => {
        throw Error();
      })
    )[0].unavailable,
    true,
  );
  await feederRosters(db, '#QQQ', read, []);
  assert.deepEqual(await feederRosters(db, '#QQQ', read), []);
});
