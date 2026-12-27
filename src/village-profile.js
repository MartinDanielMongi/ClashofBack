import { groupWarPerformance } from './formation.js';

const goals = { streak: 10, resisted: 3, gifts: 5000, tenure: 180, perfect: 10 };
const metrics = ['donations', 'offense', 'defense', 'stars', 'reputation'];
const round = n => Math.round(n * 100) / 100;

function bestRun(values) {
  let best = 0, run = 0;
  for (const won of values) {
    run = won ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best;
}

// El historial llega de la guerra más reciente a la más antigua.
export function villageStandings(members, reputation, rows) {
  const stats = groupWarPerformance(rows);
  const rep = new Map(reputation.map(m => [m.tag, m]));
  const records = members.map(({ tag, donations }) => {
    const record = stats.get(tag);
    const wars = rows.filter(r => r.tag === tag).reverse();
    const values = {
      donations: donations ?? null,
      offense: record?.performance == null ? null : round(record.performance),
      defense: record?.defense.score ?? null,
      stars: record?.stars ?? null,
      reputation: rep.get(tag)?.points ?? null,
    };
    const badges = {
      streak: bestRun(wars.flatMap(w => w.targets.map(hit => hit.stars === 3))),
      resisted: Math.max(0, ...wars.map(({ defense: d }) => d ? d.attempts - Number(d.stars === 3) : 0)),
      gifts: donations ?? 0,
      tenure: rep.get(tag)?.days ?? 0,
      perfect: bestRun(wars.map(w => w.opportunities > 0 && w.attacks === w.opportunities)),
    };
    return { tag, values, badges };
  });
  for (const key of metrics) {
    const ranked = records.filter(m => Number.isFinite(m.values[key])).sort((a,b) => b.values[key] - a.values[key]);
    let rank, previous;
    ranked.forEach((m, i) => {
      const value = m.values[key];
      if (previous !== value) rank = i + 1;
      previous = value;
      m.values[key] = { rank, value, total: ranked.length };
    });
  }
  return records;
}

export function createVillageProfile({ db, community, history, now = Date.now }) {
  return async function snapshot(clan, playerTag) {
    const day = Math.floor(now() / 86400000);
    if (!playerTag && await db.one('SELECT 1 FROM village_ranks WHERE clan=? AND day_id=?', clan.tag, day)) return;
    const [rep, rows] = await Promise.all([
      community.observedRanking(clan),
      history?.recentPerformance?.(clan.tag, 'all') ?? [],
    ]);
    const records = villageStandings(clan.memberList, rep, rows);
    const positions = Object.fromEntries(records.map(({ tag, values }) =>
      [tag, metrics.map(k => values[k]?.rank ?? null)]));
    const sorted = records.slice().sort((a, b) => a.tag.localeCompare(b.tag));
    await db.transaction(async tx => {
      await tx.run(
        'INSERT INTO village_ranks VALUES(?,?,?) ON DUPLICATE KEY UPDATE positions=VALUES(positions)',
        clan.tag, day, JSON.stringify(positions),
      );
      await tx.run('DELETE FROM village_ranks WHERE clan=? AND day_id<?', clan.tag, day - 7);
      await tx.run(
        `INSERT INTO village_badges (clan,tag,streak,resisted,gifts,tenure,perfect)
         VALUES ${sorted.map(() => '(?,?,?,?,?,?,?)').join(',')}
         ON DUPLICATE KEY UPDATE streak=GREATEST(streak,VALUES(streak)),
         resisted=GREATEST(resisted,VALUES(resisted)), gifts=GREATEST(gifts,VALUES(gifts)),
         tenure=GREATEST(tenure,VALUES(tenure)), perfect=GREATEST(perfect,VALUES(perfect))`,
        ...sorted.flatMap(({ tag, badges }) => [clan.tag, tag, ...Object.keys(goals).map(key => badges[key])]),
      );
    }, { retries: 1 });
    if (!playerTag) return;
    const { values } = records.find(m => m.tag === playerTag);
    const previous = await db.one('SELECT positions FROM village_ranks WHERE clan=? AND day_id=?', clan.tag, day - 7);
    const lastWeek = previous && JSON.parse(previous.positions)[playerTag];
    metrics.forEach((key, i) => {
      if (values[key]) values[key].change = lastWeek?.[i] == null ? null : lastWeek[i] - values[key].rank;
    });
    const best = await db.one('SELECT * FROM village_badges WHERE clan=? AND tag=?', clan.tag, playerTag);
    return {
      ranks: values,
      wars: new Set(rows.map(row => row.warId)).size,
      badges: Object.entries(goals).map(([id, goal]) => ({ id, goal, best: best[id] })),
    };
  };
}
