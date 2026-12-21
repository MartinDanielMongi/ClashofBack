import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recommendFormation } from './formation.js';

const roster = ['A', 'B', 'C', 'D', 'E'].map(tag => ({
  tag, name: 'Mismo nombre', score: 80, heroes: 90, units: 72, spells: 85,
}));
const samples = (tag, n, used, limit, difference = 0) => Array.from({ length: n }, (_, warId) => ({
  tag, warId, opportunities: limit, attacks: used, stars: used * 3, destruction: used * 100, triples: used,
  targets: Array.from({ length: used }, () => ({ stars: 3, difference })),
}));

test('iguala el rendimiento perfecto en normales y CWL y cuenta las ausencias sin duplicar guerras', () => {
  const { players, wars } = recommendFormation(roster, [
    ...samples('A', 3, 2, 2), ...samples('B', 6, 1, 1),
    ...samples('C', 3, 1, 2), ...samples('D', 3, 0, 2), ...samples('Ex', 3, 2, 2),
  ]);
  assert.equal(wars, 6);
  assert.deepEqual(players.map(p => p.tag), ['A', 'B', 'E', 'C', 'D']);
  assert.deepEqual(players.map(p => p.score), [85, 85, 68.13, 62.5, 40]);
  assert.deepEqual(players.map(p => p.starsPerWar), [6, 3, null, 3, 0]);
  assert.equal(players[4].starsPerAttack, null);
  assert.equal(players[3].destruction, 100);
});

test('modera las muestras pequeñas y permite elegir por aldea si falta historial', () => {
  const { players } = recommendFormation(roster, [...samples('A', 1, 1, 1), ...samples('B', 6, 0, 1)]);
  assert.equal(players[0].score, 66.25);
  const noHistory = recommendFormation([...roster, { ...roster[0], tag: 'F', score: 84 }], []);
  assert.equal(noHistory.baseline, null);
  assert.equal(noHistory.players[0].tag, 'F');
  assert.equal(noHistory.players[0].score, 84);
  assert.equal(noHistory.players[0].performance, null);
});

test('un triple vale más contra un TH superior y la ponderación se limita a dos niveles', () => {
  const { players } = recommendFormation(roster, roster.flatMap(({ tag }, i) =>
    samples(tag, 6, 1, 1, [-4, -1, 0, 1, 5][i])));
  assert.deepEqual(players.map(p => p.tag), ['E', 'D', 'C', 'B', 'A']);
  assert.deepEqual(players.map(p => p.weightedStarsPerAttack), [3.6, 3.3, 3, 2.7, 2.4]);
  assert.deepEqual(players.map(p => p.performance), [100, 95, 90, 85, 80]);
  assert.ok(players.every(p => p.starsPerWar === 3 && p.starsPerAttack === 3 && p.triples === 6));
});

test('ajusta cada ataque por sus propias estrellas y conserva el valor si falta el TH', () => {
  const rows = [
    { ...samples('A', 1, 2, 2)[0], stars: 4, triples: 1,
      targets: [{ stars: 3, difference: -1 }, { stars: 1, difference: 1 }] },
    ...samples('B', 1, 1, 1, null), ...samples('C', 1, 1, 1),
  ];
  const { players } = recommendFormation(roster, rows);
  const find = tag => players.find(p => p.tag === tag);
  assert.equal(find('A').weightedStarsPerAttack, 1.9);
  assert.equal(find('A').starsPerWar, 4);
  assert.deepEqual(find('A').opponents, { lower: 1, equal: 0, higher: 1, unknown: 0 });
  assert.equal(find('B').opponents.unknown, 1);
  assert.equal(find('B').score, find('C').score);
  assert.equal(find('D').weightedStarsPerAttack, null);
});

test('a igual aldea y ofensiva, resistir más intentos mejora el índice de titulares', () => {
  const rows = roster.flatMap(({ tag }, i) => samples(tag, 3, 2, 2).map(row => ({
    ...row, defense: { attempts: i + 1, stars: 3 },
  })));
  const { players } = recommendFormation(roster, rows);
  assert.deepEqual(players.map(p => p.tag), ['E', 'D', 'C', 'B', 'A']);
  assert.deepEqual(players.map(p => p.defense.score), [100, 75, 50, 25, 0]);
  assert.deepEqual(players.map(p => p.score), [88, 83, 78, 73, 68]);
  assert.ok(players.every(p => p.defense.weight === 20 && p.performance === 90));
  assert.equal(players[1].defense.fourthOrLater, 3);
  assert.equal(players[2].defense.thirdTry, 3);
  assert.equal(players[4].defense.firstTry, 3);
});

test('promedia por guerra atacada y excluye del promedio de intentos las bases sin triple', () => {
  const rows = samples('A', 5, 1, 1);
  const defenses = [
    { attempts: 2, stars: 2 }, { attempts: 1, stars: 3 }, { attempts: 4, stars: 3 },
    { attempts: 0, stars: 0 }, null,
  ];
  const { players } = recommendFormation(roster, rows.map((row, i) => ({ ...row, defense: defenses[i] })));
  const d = players.find(p => p.tag === 'A').defense;
  assert.deepEqual(d, {
    wars: 3, untouched: 1, unknown: 1, held: 1, firstTry: 1, secondTry: 0, thirdTry: 0,
    fourthOrLater: 1, attemptsPerTriple: 2.5, score: 48.33, adjusted: 48.33, weight: 20,
  });
});

test('sin ataques rivales no hay ajuste, una sola defensa pesa menos y los puntos tienen tope', () => {
  const rows = samples('A', 3, 2, 2);
  const get = () => recommendFormation(roster, rows).players.find(p => p.tag === 'A');
  const original = get().score;
  rows[1].defense = { attempts: 0, stars: 0 };
  assert.equal(get().score, original);
  assert.equal(get().defense.score, null);
  rows[0].defense = { attempts: 6, stars: 1 };
  assert.equal(get().defense.weight, 6.67);
  assert.equal(get().defense.score, 100);
  assert.equal(get().defense.attemptsPerTriple, null);
  assert.equal(get().score, 88);
});

test('no haber sido atacado no mejora el puesto frente a una defensa media', () => {
  const rows = roster.slice(0, 4).flatMap(({ tag }, i) => samples(tag, 3, 2, 2).map((row, n) => ({
    ...row, defense: { attempts: i === 3 && n > 0 ? 0 : [1, 3, 0, 2][i], stars: 3 },
  })));
  const { players } = recommendFormation(roster, rows);
  const find = tag => players.find(m => m.tag === tag);
  assert.equal(find('C').defense.score, null);
  assert.equal(find('C').defense.adjusted, 25);
  assert.equal(find('D').defense.weight, 6.67);
  assert.equal(find('C').score, find('D').score);
  assert.equal(find('E').score, find('C').score);
  assert.ok(find('B').score > find('C').score && find('C').score > find('A').score);
});
