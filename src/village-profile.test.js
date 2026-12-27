import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVillageProfile, villageStandings, villageRating, villageRewards } from './village-profile.js';
import { testDatabase } from './database/testing.js';

const members = [{ tag: '#PPP', donations: 90 }, { tag: '#YYY', donations: 300 }, { tag: '#CCC', donations: 90 }];
const maxed = { village: 'home', level: 10, maxLevel: 10 };
const profile = {
  tag: '#PPP', townHallLevel: 19, warStars: 2000, lifetimeAttackWins: 5000, lifetimeDefenseWins: 1999,
  heroes: Array(4).fill(maxed), troops: [maxed], spells: [maxed],
};

test('la puntuación no inventa defensas ni penaliza categorías sin historial', () => {
  assert.equal(villageRating({}, null).score, null);
  assert.equal(villageRating(profile, null).score, 100);
  const ranks = { offense: { value: 80 }, defense: { value: 20 } };
  const sample = { wars: 4, defended: 2, attacks: 6, opportunities: 8 };
  const partial = villageRating(profile, { ranks, sample });
  assert.equal(partial.provisional, true);
  assert.deepEqual(partial.parts, { army: 100, defense: null, war: 80, activity: 75 });
  assert.equal(partial.score, 85);
  const full = villageRating(profile, { ranks, sample: { ...sample, defended: 3 } });
  assert.equal(full.provisional, false);
  assert.equal(full.score, 69);
});

test('las insignias personales funcionan sin clan y Élite exige un récord completo por aldea', async t => {
  const db = await testDatabase();
  t.after(() => db.close());
  const initial = await villageRewards(db, profile, villageRating(profile, null));
  assert.deepEqual(initial.filter(b => b.best >= b.goal).map(b => b.id), ['verified','conqueror','warHero']);
  assert.equal(initial.at(-1).best, null);
  await villageRewards(db, profile, { provisional: false, score: 90 });
  const later = await villageRewards(db, profile, { provisional: false, score: 80 });
  assert.equal(later.at(-1).best, 90);
  const other = await villageRewards(db, { ...profile, tag:'#YYY' }, villageRating(profile, null));
  assert.equal(other.at(-1).best, null);
});
const rep = [{ tag: '#PPP', points: 3, days: 181 }, { tag: '#YYY', points: 7, days: 2 }, { tag: '#CCC', points: 5, days: 5 }];
function row(warId, tag = '#PPP', difference = 1) {
  return {
    warId, tag, attacks: 1, opportunities: 1, stars: 3, triples: 1, destruction: 100,
    targets: [{ stars: 3, difference }], defense: { stars: 3, attempts: 4 },
  };
}

test('los puestos comparten empates, ponderan TH y excluyen miembros sin muestra', () => {
  const [me, other, absent] = villageStandings(members, rep, [
    row(1), { ...row(1, '#YYY', -1), defense: null }, row(1, '#GGG'),
  ]);
  assert.deepEqual(me.values.donations, { rank: 2, total: 3, value: 90 });
  assert.equal(me.values.reputation.rank, 3);
  assert.equal(me.values.offense.rank, 1);
  assert.equal(other.values.offense.rank, 2);
  assert.deepEqual(me.values.defense, { rank: 1, total: 1, value: 75 });
  assert.equal(other.values.defense, null);
  assert.equal(absent.values.offense, null);
  assert.equal(absent.values.stars, null);
  assert.equal(other.values.stars.rank, 1);
  assert.equal(me.badges.resisted, 3);
  assert.equal(me.badges.tenure, 181);
});

test('las rachas se calculan en orden cronológico y se interrumpen al fallar', () => {
  const rows = [row(3), { ...row(2), attacks: 2, opportunities: 2, targets: [{ stars: 2 }, { stars: 3 }] },
    { ...row(1), opportunities: 2, defense: { attempts: 2, stars: 3 } }];
  const [me] = villageStandings(members, rep, rows);
  assert.equal(me.badges.streak, 2);
  assert.equal(me.badges.perfect, 2);
});

test('movimiento semanal, persistencia de insignias y aislamiento por clan y jugador', async t => {
  const db = await testDatabase();
  t.after(() => db.close());
  let day = 100;
  let rows = Array.from({ length: 10 }, (_, i) => row(10 - i));
  const snapshot = createVillageProfile({
    db, now: () => day * 86400000, history: { recentPerformance: async () => rows },
    community: { observedRanking: async () => rep },
  });
  const clan = { tag: '#GGG', memberList: members };
  await snapshot(clan);
  const first = await snapshot(clan, '#PPP');
  assert.equal(first.ranks.donations.change, null);
  assert.equal(first.wars, 10);
  assert.equal(JSON.stringify(first).includes('#YYY'), false);
  day += 7;
  rows = [];
  const changed = { ...clan, memberList: [{ ...members[0], donations: 5000 }, ...members.slice(1)] };
  const week = await snapshot(changed, '#PPP');
  assert.equal(week.ranks.donations.change, 1);
  assert.equal(week.ranks.defense, null);
  assert.equal(week.badges.filter(b => b.best >= b.goal).length, 5);
  const teamMate = await snapshot(changed, '#YYY');
  assert.equal(teamMate.ranks.donations.change, -1);
  assert.equal(teamMate.badges.filter(b => b.best >= b.goal).length, 0);
  const different = await snapshot({ ...clan, tag: '#UUU' }, '#PPP');
  assert.equal(different.ranks.donations.change, null);
  assert.equal(different.badges.find(b => b.id === 'streak').best, 0);
  day++;
  const next = await snapshot(clan, '#PPP');
  assert.equal(next.badges.find(b => b.id === 'gifts').best, 5000);
  assert.equal(next.ranks.donations.change, null);
});
