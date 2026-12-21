import { sizes } from './comparison.js';

const round = (n) => Math.round(n * 100) / 100;
const average = (total, count) => (count ? round(total / count) : null);

const perLevel = 0.1;
const maxLevels = 2;
const maxWeightedStars = 3 * (1 + perLevel * maxLevels);

// Reservar los 60 puntos del máximo para un triple dos niveles por encima.
// Dividir por oportunidades también cuenta los ataques que no se usaron.
function performance({ weightedStars, destruction, attacks, opportunities }) {
  return (60 * weightedStars / maxWeightedStars + 20 * destruction / 100 + 20 * attacks) / opportunities;
}

export function recommendFormation(roster, rows) {
  const results = new Map();
  const fields = ['attacks', 'opportunities', 'stars', 'destruction', 'triples'];
  for (const row of rows) {
    const entry = results.get(row.tag) ?? {
      wars: 0, attacks: 0, opportunities: 0, stars: 0, destruction: 0, triples: 0,
      weightedStars: 0, opponents: { lower: 0, equal: 0, higher: 0, unknown: 0 },
    };
    entry.wars++;
    for (const field of fields) entry[field] += Number(row[field]);
    entry.weightedStars += row.stars;
    entry.opponents.unknown += row.attacks;
    for (const { stars, difference } of row.targets ?? []) {
      if (!Number.isInteger(difference)) continue;
      entry.opponents.unknown--;
      entry.opponents[difference > 0 ? 'higher' : difference < 0 ? 'lower' : 'equal']++;
      entry.weightedStars += stars * perLevel * Math.max(-maxLevels, Math.min(maxLevels, difference));
    }
    results.set(row.tag, entry);
  }

  const samples = roster.map((m) => results.get(m.tag)).filter((m) => m?.opportunities);
  const baseline = samples.length
    ? samples.reduce((sum, m) => sum + performance(m), 0) / samples.length
    : null;
  const players = roster.map(({ tag, name, townHall, heroes, units, spells, warStars, warPreference, score }) => {
    const record = results.get(tag);
    const { wars = 0, attacks = 0, opportunities = 0, stars = 0, destruction = 0, triples = 0 } = record ?? {};
    // Con pocas oportunidades, acercar el rendimiento a la media del clan.
    // Una aldea nueva no debe figurar como si hubiese fallado sus ataques.
    const weight = Math.min(1, opportunities / 6);
    const recent = opportunities ? performance(record) : null;
    const adjusted = recent === null ? baseline : weight * recent + (1 - weight) * baseline;
    return {
      tag, name, townHall, warPreference, warStars, heroes: round(heroes), units: round(units), spells: round(spells),
      strength: round(score),
      performance: recent === null ? null : round(recent),
      adjustedPerformance: adjusted === null ? null : round(adjusted),
      score: round(adjusted === null ? score : (score + adjusted) / 2),
      wars, attacks, opportunities, triples, stars,
      starsPerWar: average(stars, wars),
      starsPerAttack: average(stars, attacks),
      weightedStarsPerAttack: average(record?.weightedStars, attacks),
      opponents: record?.opponents ?? null,
      destruction: average(destruction, attacks),
    };
  });
  players.sort((a, b) => b.score - a.score || b.opportunities - a.opportunities ||
    b.strength - a.strength || a.tag.localeCompare(b.tag));
  return {
    players,
    sizes: sizes.filter((size) => size <= players.length),
    wars: new Set(rows.map((row) => row.warId)).size,
    baseline: baseline === null ? null : round(baseline),
  };
}
