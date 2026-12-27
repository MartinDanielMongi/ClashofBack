import { testDatabase } from './database/testing.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHistoryStore, historyFilters } from './history.js';

export const tag = '#PPP';
export function sampleWar({
  state = 'warEnded',
  endTime = '20261220T120000.000Z',
  name = 'Jugador actual',
  attacks = true,
} = {}) {
  return {
    state,
    endTime,
    startTime: '20261219T120000.000Z',
    teamSize: 2,
    attacksPerMember: 2,
    clan: {
      tag,
      name: 'Clan propio',
      stars: attacks ? 3 : 0,
      destructionPercentage: attacks ? 50 : 0,
      attacks: attacks ? 1 : 0,
      members: [
        {
          tag: '#PYP',
          name,
          mapPosition: 1,
          townhallLevel: 16,
          attacks: attacks
            ? [
                {
                  order: 1,
                  attackerTag: '#PYP',
                  defenderTag: '#QQY',
                  stars: 3,
                  destructionPercentage: 100,
                  duration: 130,
                },
              ]
            : [],
        },
        { tag: '#PYY', name: 'Sin atacar', mapPosition: 2, townhallLevel: 15 },
      ],
    },
    opponent: {
      tag: '#QQQ',
      name: 'Rival',
      stars: 2,
      destructionPercentage: 40,
      members: [{ tag: '#QQY', name: 'Objetivo rival', mapPosition: 1 }],
    },
  };
}
async function store(t) {
  const value = createHistoryStore({ db: await testDatabase() });
  t.after(async () => await value.close());
  return value;
}
const input = (war) => ({ clanTag: tag, kind: 'normal', war });
function summary(war) {
  const result = structuredClone(war);
  delete result.clan.members;
  delete result.opponent.members;
  result.result = 'win';
  return { ...input(result), summary: true };
}

test('una guerra repetida actualiza su captura sin duplicar guerras, miembros ni ataques', async (t) => {
  const h = await store(t),
    war = sampleWar();
  await h.saveSnapshot(input(war));
  await h.saveSnapshot(input(war));
  const result = await h.query(tag);
  assert.equal(result.wars.length, 1);
  assert.equal(result.summary.detailed, 1);
  assert.equal(result.members.length, 2);
  assert.equal(result.members.find((m) => m.tag === '#PYP').attacks, 1);
  assert.equal((await h.db.one('SELECT COUNT(*) n FROM history_attacks')).n, 1);
});
test('la formación usa las 10 últimas guerras completas del tipo elegido y conserva a quien no atacó', async (t) => {
  const h = await store(t);
  for (let day = 10; day <= 20; day++) {
    await h.saveSnapshot(input(sampleWar({ endTime: '202612' + day + 'T120000.000Z', attacks: day !== 10 })));
  }
  await h.saveSnapshot(summary(sampleWar({ endTime: '20261221T120000.000Z' })));
  await h.saveSnapshot(input(sampleWar({ state: 'inWar', endTime: '20261222T120000.000Z' })));
  await h.saveSnapshot({ ...input(sampleWar()), kind: 'cwl', warTag: '#WAR' });
  const normal = await h.recentPerformance(tag, 'normal');
  assert.equal(normal.length, 20);
  assert.equal(normal.filter(r => r.stars === 3 && r.destruction === 100 && r.triples === 1).length, 10);
  assert.ok(normal.filter(r => r.tag === '#PYY').every(r => r.attacks === 0 && r.opportunities === 2));
  const cwl = await h.recentPerformance(tag, 'cwl');
  assert.equal(cwl.length, 2);
  assert.equal(cwl[0].opportunities, 1);
  assert.equal((await h.recentPerformance(tag, 'all')).length, 20);
  assert.deepEqual(await h.recentPerformance('#QQQ', 'all'), []);
});

test('la formación compara los ayuntamientos de la guerra por tag, incluidos los de CWL', async (t) => {
  const h = await store(t);
  const war = sampleWar();
  const attacker = war.clan.members[0];
  war.opponent.members[0].townhallLevel = 17;
  war.opponent.members.unshift({ tag: '#QYY', townHallLevel: 14 });
  attacker.attacks.push({ ...attacker.attacks[0], order: 2, defenderTag: '#QYY', stars: 2, destructionPercentage: 75 });
    attacker.attacks.reverse();
  war.clan.attacks = 2;
  await h.saveSnapshot(input(war));
  const cwl = sampleWar();
  cwl.clan.members[0].townhallLevel = 17;
  cwl.opponent.members[0].townhallLevel = 16;
  await h.saveSnapshot({ ...input(cwl), kind: 'cwl', warTag: '#WAR' });
  const normal = await h.recentPerformance(tag, 'normal');
  assert.deepEqual(normal.find(r => r.tag === '#PYP').targets, [
    { stars: 3, difference: 1 }, { stars: 2, difference: -2 },
  ]);
  assert.deepEqual(normal.find(r => r.tag === '#PYY').targets, []);
    const totals = await h.reputationTotals(tag);
    assert.deepEqual(totals, [{ tag: '#PYP', attacks: 3, triples: 2 }]);
  const league = await h.recentPerformance(tag, 'cwl');
  assert.deepEqual(league.find(r => r.tag === '#PYP').targets, [{ stars: 3, difference: -1 }]);
  assert.equal((await h.query(tag)).members.find(m => m.tag === '#PYP').stars, 8);
});

test('ordena ataques de distintos rivales por aldea y deja de contar al primer triple', async (t) => {
  const h = await store(t);
  const war = sampleWar();
  const hit = (order, stars, defenderTag = '#PYP') => ({ order, defenderTag, stars });
  war.clan.members[0].opponentAttacks = 4;
  war.clan.members[1].opponentAttacks = 2;
  war.opponent.members = [
    { tag: '#AAA', attacks: [hit(8, 3), hit(2, 1, '#PYY')] },
    { tag: '#BBB', attacks: [hit(3, 1), hit(6, 3)] },
    { tag: '#CCC', attacks: [hit(4, 2), hit(7, 2, '#PYY')] },
  ];
  await h.saveSnapshot(input(war));
  const rows = await h.recentPerformance(tag, 'normal');
  assert.deepEqual(rows.find(r => r.tag === '#PYP').defense, { attempts: 3, stars: 3 });
  assert.deepEqual(rows.find(r => r.tag === '#PYY').defense, { attempts: 2, stars: 2 });
});

test('CWL distingue defensas completas, bases sin atacar y capturas sin orden o incompletas', async (t) => {
  const h = await store(t);
  const war = sampleWar();
  war.opponent.attacks = 2;
  const first = { order: 2, stars: 2, defenderTag: '#PYP' };
  const next = { order: 4, stars: 3, defenderTag: '#PYP' };
  war.opponent.members = [{ tag: '#AAA', attacks: [next] }, { tag: '#BBB', attacks: [first] }];
  const read = async () => {
    await h.saveSnapshot({ ...input(war), kind: 'cwl', warTag: '#WAR' });
    const rows = await h.recentPerformance(tag, 'cwl');
    return new Map(rows.map(row => [row.tag, row.defense]));
  };
  const data = await read();
  assert.deepEqual(data.get('#PYP'), { attempts: 2, stars: 3 });
  assert.deepEqual(data.get('#PYY'), { attempts: 0, stars: 0 });
  next.order = 2;
  assert.equal((await read()).get('#PYP'), null);
  delete next.order;
  assert.equal((await read()).get('#PYP'), null);
  next.order = 4;
  war.clan.members[0].opponentAttacks = 3;
  assert.equal((await read()).get('#PYP'), null);
  delete war.opponent.attacks;
  assert.equal((await read()).get('#PYY'), null);
});

test('normal y CWL suman oportunidades distintas y no incluyen suplentes', async (t) => {
  const h = await store(t),
    war = sampleWar();
  await h.saveSnapshot(input(war));
  await h.saveSnapshot({ ...input(war), kind: 'cwl', warTag: '#WAR', season: '2026-12', round: 2 });
  const result = await h.query(tag),
    a = result.members.find((m) => m.tag === '#PYP'),
    b = result.members.find((m) => m.tag === '#PYY');
  assert.equal(a.wars, 2);
  assert.equal(a.attacks, 2);
  assert.equal(a.opportunities, 3);
  assert.equal(a.missed, 1);
  assert.equal(a.stars, 6);
  assert.equal(a.averageStars, 3);
  assert.equal(a.averageDestruction, 100);
  assert.equal(a.usage, 66.7);
  assert.equal(b.attacks, 0);
  assert.equal(b.missed, 3);
  assert.equal(b.averageStars, null);
  assert.equal(result.members.length, 2);
});
test('solo resultados y capturas parciales no producen ausencias ni promedios de miembros', async (t) => {
  const h = await store(t);
  await h.saveSnapshot(summary(sampleWar()));
  await h.saveSnapshot(input(sampleWar({ state: 'inWar', endTime: '20261221T120000.000Z' })));
  const result = await h.query(tag);
  assert.equal(result.summary.total, 2);
  assert.equal(result.summary.summaries, 1);
  assert.equal(result.summary.detailed, 0);
  assert.deepEqual(result.members, []);
});
test('pasar de preparación a batalla y final conserva el id y recién al finalizar evalúa rendimiento', async (t) => {
  const h = await store(t);
  const first = await h.saveSnapshot(input(sampleWar({ state: 'preparation', attacks: false })));
  await h.saveSnapshot(input(sampleWar({ state: 'inWar' })));
  assert.equal((await h.query(tag)).members.length, 0);
  const final = await h.saveSnapshot(input(sampleWar()));
  assert.equal(final.id, first.id);
  assert.equal((await h.query(tag)).summary.total, 1);
  assert.equal((await h.query(tag)).summary.detailed, 1);
});
test('capturas viejas o resúmenes nunca degradan una guerra final completa', async (t) => {
  const h = await store(t),
    war = sampleWar();
  const saved = await h.saveSnapshot(input(war));
  await h.saveSnapshot(input(sampleWar({ state: 'inWar', attacks: false })));
  await h.saveSnapshot(summary(war));
  assert.equal((await h.detail(tag, saved.id)).coverage, 'final');
  assert.equal((await h.detail(tag, saved.id)).analysis.attacks.length, 1);
});
test('un resumen final completa el resultado de una captura parcial sin inventar los ataques finales', async (t) => {
  const h = await store(t);
  const saved = await h.saveSnapshot(input(sampleWar({ state: 'inWar' })));
  await h.saveSnapshot(summary(sampleWar()));
  const detail = await h.detail(tag, saved.id);
  assert.equal(detail.coverage, 'partial');
  assert.equal(detail.data.state, 'warEnded');
  assert.equal(detail.analysis.attacks.length, 1);
  assert.equal((await h.query(tag)).members.length, 0);
  await h.saveSnapshot(input(sampleWar()));
  assert.equal((await h.detail(tag, saved.id)).coverage, 'final');
});
test('el detalle recibido después de un resumen se une a la misma guerra', async (t) => {
  const h = await store(t),
    war = sampleWar();
  const first = await h.saveSnapshot(summary(war));
  const second = await h.saveSnapshot(input(war));
  assert.equal(first.id, second.id);
  assert.equal((await h.query(tag)).summary.total, 1);
  assert.equal((await h.query(tag)).summary.detailed, 1);
});
test('una captura final con ataques faltantes permanece parcial', async (t) => {
  const h = await store(t),
    war = sampleWar();
  war.clan.attacks = 2;
  await h.saveSnapshot(input(war));
  assert.equal((await h.query(tag)).wars[0].coverage, 'partial');
  assert.deepEqual((await h.query(tag)).members, []);
});
test('CWL se orienta al clan propio y se identifica por warTag aunque cambie la fecha', async (t) => {
  const h = await store(t),
    war = sampleWar();
  const flipped = { ...war, clan: war.opponent, opponent: war.clan };
  const first = await h.saveSnapshot({
    ...input(flipped),
    kind: 'cwl',
    warTag: '#WAR',
    season: '2026-12',
    round: 1,
  });
  await h.saveSnapshot({ ...input({ ...war, endTime: '20261220T120001.000Z' }), kind: 'cwl', warTag: '#WAR' });
  assert.equal((await h.query(tag)).summary.total, 1);
  const detail = await h.detail(tag, first.id);
  assert.equal(detail.data.clan.tag, tag);
  assert.equal(detail.round, 1);
  assert.equal(detail.season, '2026-12');
  assert.equal(detail.analysis.attacksPerMember, 1);
});
test('filtros UTC, tipo y timeline respetan el clan y conservan el nombre más reciente', async (t) => {
  const h = await store(t);
  await h.saveSnapshot(input(sampleWar({ endTime: '20261218T235959.000Z', name: 'Nombre viejo' })));
  await h.saveSnapshot({ ...input(sampleWar({ endTime: '20261219T000000.000Z' })), kind: 'cwl', warTag: '#WAR' });
  const result = await h.query(tag, { from: '2026-12-19', to: '2026-12-19', kind: 'cwl' });
  assert.equal(result.summary.total, 1);
  assert.equal(result.members[0].name, 'Jugador actual');
  assert.equal((await h.timeline(tag, '#PYP')).length, 2);
  assert.equal((await h.timeline(tag, '#PYP', { kind: 'normal' })).length, 1);
  assert.equal((await h.query('#OTHER')).summary.total, 0);
  assert.equal(await h.detail('#OTHER', result.wars[0].id), null);
  assert.equal((await h.timeline('#OTHER', '#PYP')).length, 0);
});
test('paginación no recorta las estadísticas acumuladas', async (t) => {
  const h = await store(t);
  for (let day = 1; day <= 25; day++)
    await h.saveSnapshot(input(sampleWar({ endTime: `202611${String(day).padStart(2, '0')}T120000.000Z` })));
  const result = await h.query(tag, { page: 2 });
  assert.equal(result.wars.length, 5);
  assert.equal(result.pagination.pages, 2);
  assert.equal(result.members[0].wars, 25);
});
test('los datos sobreviven al cierre y reapertura de MySQL', async () => {
  let h = createHistoryStore({ db: await testDatabase() });
  try {
    await h.track(tag);
    await h.saveSnapshot(input(sampleWar()));
    await h.close();
    h = createHistoryStore({ db: await testDatabase(false) });
    assert.equal((await h.query(tag)).summary.total, 1);
    assert.deepEqual(await h.tracked(), [tag]);
  } finally {
    await h.close();
  }
});
test('no guarda demo, guerras sin identidad ni resumen agregado de CWL', async (t) => {
  const h = await store(t);
  assert.equal((await h.saveSnapshot({ ...input(sampleWar()), mode: 'demo' })).saved, false);
  assert.equal((await h.saveSnapshot(input({ state: 'notInWar' }))).saved, false);
  assert.equal((await h.saveSnapshot(input({ ...sampleWar(), endTime: null }))).saved, false);
  assert.equal((await h.saveSnapshot(input({ ...sampleWar(), opponent: {} }))).saved, false);
  assert.equal((await h.query(tag)).summary.total, 0);
});
test('valida fechas, rangos, tipo y página', () => {
  for (const filters of [
    { from: '2026-02-30' },
    { from: '2026-12-20', to: '2026-12-19' },
    { kind: 'unsafe' },
    { page: -1 },
    { page: 'NaN' },
  ])
    assert.throws(
      () => historyFilters(filters),
      (error) => error.status === 400,
    );
});

test('una captura de preparación antigua no reemplaza una batalla ya observada', async (t) => {
  const h = await store(t);
  const saved = await h.saveSnapshot(input(sampleWar({ state: 'inWar', attacks: false })));
  await h.saveSnapshot(input(sampleWar({ state: 'preparation', attacks: false })));
  assert.equal((await h.detail(tag, saved.id)).data.state, 'inWar');
  assert.ok(Number.isFinite(Date.parse((await h.detail(tag, saved.id)).data.endTime)));
});
