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

function summarizeDefense(rows) {
  const evaluated = rows.filter(row => row?.attempts > 0);
  const triples = evaluated.filter(row => row.stars === 3);
  const points = evaluated.reduce((total, { attempts, stars }) => {
    const resisted = stars === 3 ? attempts - 1 : attempts;
    return total + Math.min(100, 25 * resisted + 20 * (3 - stars));
  }, 0);
  return {
    wars: evaluated.length,
    untouched: rows.filter(row => row?.attempts === 0).length,
    unknown: rows.filter(row => row == null).length,
    held: evaluated.length - triples.length,
    firstTry: triples.filter(row => row.attempts === 1).length,
    secondTry: triples.filter(row => row.attempts === 2).length,
    thirdTry: triples.filter(row => row.attempts === 3).length,
    fourthOrLater: triples.filter(row => row.attempts >= 4).length,
    attemptsPerTriple: average(triples.reduce((n, row) => n + row.attempts, 0), triples.length),
    score: average(points, evaluated.length),
  };
}

export function groupWarPerformance(rows) {
  const results = new Map();
  const fields = ['attacks', 'opportunities', 'stars', 'destruction', 'triples'];
  for (const row of rows) {
    const entry = results.get(row.tag) ?? {
      wars: 0, attacks: 0, opportunities: 0, stars: 0, destruction: 0, triples: 0,
      defenses: [],
      weightedStars: 0, opponents: { lower: 0, equal: 0, higher: 0, unknown: 0 },
    };
    entry.wars++;
    entry.defenses.push(row.defense);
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

  for (const record of results.values()) {
    record.performance = record.opportunities ? performance(record) : null;
    record.defense = summarizeDefense(record.defenses);
  }
  return results;
}

export function recommendFormation(roster, rows) {
  const results = groupWarPerformance(rows);
  const samples = roster.map((m) => results.get(m.tag)).filter((m) => m?.opportunities);
  const baseline = samples.length
    ? samples.reduce((sum, m) => sum + m.performance, 0) / samples.length
    : null;
  const defenses = new Map(roster.map(({ tag }) => [tag, results.get(tag)?.defense ?? summarizeDefense([])]));
  const observed = [...defenses.values()].filter(d => d.wars);
  const defenseBaseline = observed.length
    ? observed.reduce((sum, d) => sum + d.score * d.wars, 0) / observed.reduce((n, d) => n + d.wars, 0)
    : null;
  const players = roster.map(({ tag, name, townHall, heroes, units, spells, warStars, warPreference, score }) => {
    const record = results.get(tag);
    const { wars = 0, attacks = 0, opportunities = 0, stars = 0, destruction = 0, triples = 0 } = record ?? {};
    // Con pocas oportunidades, acercar el rendimiento a la media del clan.
    // Una aldea nueva no debe figurar como si hubiese fallado sus ataques.
    const weight = Math.min(1, opportunities / 6);
    const recent = record?.performance ?? null;
    const adjusted = recent === null ? baseline : weight * recent + (1 - weight) * baseline;
    const baseScore = adjusted === null ? score : (score + adjusted) / 2;
    const defense = defenses.get(tag);
    // Usar la misma escala para todo el equipo. Una aldea sin ataques recibidos
    // no debe superar a las demás solo por quedar exenta del componente defensivo.
    const confidence = Math.min(1, defense.wars / 3);
    const adjustedDefense = defenseBaseline === null ? null
      : confidence * (defense.score ?? 0) + (1 - confidence) * defenseBaseline;
    return {
      tag, name, townHall, warPreference, warStars, heroes: round(heroes), units: round(units), spells: round(spells),
      strength: round(score),
      performance: recent === null ? null : round(recent),
      adjustedPerformance: adjusted === null ? null : round(adjusted),
      defense: {
        ...defense,
        weight: round(20 * confidence),
        adjusted: adjustedDefense === null ? null : round(adjustedDefense),
      },
      score: round(adjustedDefense === null ? baseScore : baseScore * 0.8 + adjustedDefense * 0.2),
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
