// Ciclo de donaciones de 4 semanas, anclado al reinicio del 2 de noviembre de 2026, 05:00 UTC.
// https://clashscout.gg/news/activity-score-season-update
// https://warreport.app/about/blog/events/
const cycle = 28 * 86400000;
const anchor = Date.UTC(2026, 10, 2, 5);
export const seasonStart = (time) => anchor + Math.floor((time - anchor) / cycle) * cycle;

export async function recordDonations(db, clan, at) {
  // El contador del juego ya es acumulativo durante la temporada. No sumar cada lectura.
  const counts = {};
  for (const member of clan.memberList) {
    if (!Number.isSafeInteger(member.donations) || member.donations < 0) return;
    counts[member.tag] = member.donations;
  }
  await db.run(
    `INSERT INTO donation_seasons(clan,season_start,observed_at,totals) VALUES(?,?,?,?)
    ON DUPLICATE KEY UPDATE totals=IF(VALUES(observed_at)>=observed_at,VALUES(totals),totals),
    observed_at=GREATEST(observed_at,VALUES(observed_at))`,
    clan.tag,
    seasonStart(at),
    at,
    JSON.stringify(counts),
  );
}

function standings(members, totals) {
  return members
    .map(({ name, tag }) => ({ name, tag, points: totals.get(tag) ?? 0 }))
    .filter((m) => m.points > 0)
    .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name, 'es') || a.tag.localeCompare(b.tag));
}

export function starBoard(wars, count, members) {
  const selected = wars.slice(0, count);
  const totals = new Map();
  // La lista está ordenada de más reciente a más antigua. Priorizar el nombre actual.
  const names = new Map(members.map((m) => [m.tag, m.name]));
  const complete = selected.filter((w) => w.coverage === 'final');
  for (const war of complete) {
    for (const [tag, stars] of Object.entries(war.scores)) {
      if (!names.has(tag)) names.set(tag, war.names?.[tag] ?? tag);
      totals.set(tag, (totals.get(tag) ?? 0) + stars);
    }
  }
  const participants = Array.from(totals, ([tag, points]) => ({ tag, points, name: names.get(tag) }));
  return {
    ready: count > 0 && complete.length === count,
    participants,
    entries: standings(participants, totals),
    period: { wars: selected.map(({ scores, names, ...war }) => war), count, complete: complete.length },
  };
}

export async function prizeBoards(db, clan, members, at) {
  // Partir de las alineaciones: cero estrellas no es lo mismo que no haber participado.
  const rows = await db.all(
    `SELECT w.id,w.kind,w.end_time,w.opponent_name,w.coverage,m.tag,m.name,COALESCE(SUM(a.stars),0) AS stars
    FROM history_wars w LEFT JOIN history_members m ON m.war_id=w.id
    LEFT JOIN history_attacks a ON a.war_id=m.war_id AND a.attacker_tag=m.tag
    WHERE w.clan_tag=? AND w.state='warEnded'
    GROUP BY w.id,w.kind,w.end_time,w.opponent_name,w.coverage,m.tag,m.name
    ORDER BY w.end_time DESC,w.id DESC`,
    clan,
  );
  const wars = [];
  for (const row of rows) {
    if (wars.at(-1)?.id !== row.id)
      wars.push({
        id: row.id,
        kind: row.kind,
        end: row.end_time,
        opponent: row.opponent_name,
        coverage: row.coverage,
        scores: {},
        names: {},
      });
    if (row.tag) {
      if (row.coverage === 'final') wars.at(-1).scores[row.tag] = row.stars;
      wars.at(-1).names[row.tag] = row.name;
    }
  }
  const end = seasonStart(at),
    start = end - cycle;
  const record = await db.one(
    'SELECT observed_at,totals FROM donation_seasons WHERE clan=? AND season_start=?',
    clan,
    start,
  );
  const donations = record ? new Map(Object.entries(JSON.parse(record.totals))) : new Map();
  return {
    wars,
    stars5: starBoard(wars, 5, members),
    stars6: starBoard(wars, 6, members),
    donations: {
      ready: !!record,
      recordedTags: members.filter((m) => donations.has(m.tag)).map((m) => m.tag),
      period: { start, end, observedAt: record?.observed_at ?? null },
      entries: standings(members, donations),
    },
  };
}
