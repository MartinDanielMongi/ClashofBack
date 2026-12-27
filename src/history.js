import { analyzeWar } from './war.js';
import { isDeepStrictEqual } from 'node:util';
import { insertRows } from './database/batch.js';

export function isoTime(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\.\d+)?Z$/,
    '$1-$2-$3T$4:$5:$6$7Z',
  );
  const date = new Date(normalized);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
function warTownHall(member) {
  const level = member.townhallLevel ?? member.townHallLevel;
  return Number.isInteger(level) && level > 0 ? level : null;
}

// El orden de la lista de miembros no indica cuándo atacó cada rival.
function defensesByMember(clan, opponent) {
  const received = new Map(clan.members.map(member => [member.tag, []]));
  const attacks = (opponent?.members ?? []).flatMap(member => member.attacks ?? []);
  for (const hit of attacks) received.get(hit.defenderTag)?.push(hit);
  const complete = opponent?.attacks === attacks.length &&
    attacks.every(hit => received.has(hit.defenderTag));
  const result = new Map();
  for (const member of clan.members) {
    const hits = received.get(member.tag);
    // Muchos registros históricos solo traen el contador individual.
    const verified = member.opponentAttacks == null ? complete : member.opponentAttacks === hits.length;
    if (!verified || hits.some(hit => !Number.isInteger(hit.stars) || hit.stars < 0 || hit.stars > 3))
      continue;
    if (hits.length > 1) {
      if (hits.some(hit => !Number.isInteger(hit.order) || hit.order < 1) ||
          new Set(hits.map(hit => hit.order)).size !== hits.length) continue;
      hits.sort((a, b) => a.order - b.order);
    }
    const triple = hits.findIndex(hit => hit.stars === 3);
    result.set(member.tag, {
      attempts: triple === -1 ? hits.length : triple + 1,
      stars: Math.max(0, ...hits.map(hit => hit.stars)),
    });
  }
  return result;
}

function resultOf(war) {
  if (war.state !== 'warEnded') return null;
  if (['win', 'lose', 'tie'].includes(war.result)) return war.result;
  const a = war.clan,
    b = war.opponent;
  if (!Number.isFinite(a?.stars) || !Number.isFinite(b?.stars)) return null;
  if (a.stars !== b.stars) return a.stars > b.stars ? 'win' : 'lose';
  if (!Number.isFinite(a.destructionPercentage) || !Number.isFinite(b.destructionPercentage)) return null;
  return a.destructionPercentage === b.destructionPercentage
    ? 'tie'
    : a.destructionPercentage > b.destructionPercentage
      ? 'win'
      : 'lose';
}
function mergeWar(details, summary) {
  return {
    ...details,
    ...summary,
    clan: { ...details.clan, ...summary.clan, members: details.clan.members },
    opponent: { ...details.opponent, ...summary.opponent, members: details.opponent.members },
  };
}
export function historyFilters(query = {}) {
  const kind = query.kind ?? 'all';
  if (!['all', 'normal', 'cwl'].includes(kind))
    throw Object.assign(new Error('Tipo de guerra inválido.'), { status: 400 });
  function date(value) {
    if (!value) return null;
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || isoTime(value)?.slice(0, 10) !== value)
      throw Object.assign(new Error('Fecha inválida. Usá AAAA-MM-DD.'), { status: 400 });
    return value;
  }
  const from = date(query.from),
    to = date(query.to);
  if (from && to && from > to)
    throw Object.assign(new Error('La fecha inicial no puede ser posterior a la final.'), { status: 400 });
  const page = Number(query.page ?? 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 100000)
    throw Object.assign(new Error('Página inválida.'), { status: 400 });
  return { kind, from, to, page };
}
export function createHistoryStore({ db }) {
  async function track(clanTag) {
    await db.run(
      'INSERT INTO tracked_clans(clan_tag,created_at,warnings) VALUES(?,?,?) ON DUPLICATE KEY UPDATE clan_tag=clan_tag',
      clanTag,
      Date.now(),
      '[]',
    );
  }
  async function syncStatus(clanTag, warnings) {
    const now = Date.now();
    await db.run(
      `INSERT INTO tracked_clans(clan_tag,created_at,last_sync,warnings) VALUES(?,?,?,?)
       ON DUPLICATE KEY UPDATE last_sync=VALUES(last_sync),warnings=VALUES(warnings)`,
      clanTag, now, now, JSON.stringify(warnings),
    );
  }
  function saveSnapshot({
    clanTag,
    kind,
    war,
    warTag = null,
    season = null,
    round = null,
    mode = 'live',
    summary = false,
    archive = false,
  }) {
    if (mode !== 'live' || !['normal', 'cwl'].includes(kind) || !war || war.state === 'notInWar')
      return { saved: false };
    if (war.opponent?.tag === clanTag) war = { ...war, clan: war.opponent, opponent: war.clan };
    if (war.clan?.tag !== clanTag || !war.opponent?.tag) return { saved: false };
    const endTime = isoTime(war.endTime);
    if (!endTime || (kind === 'cwl' && !warTag)) return { saved: false };
    const originalKey = kind === 'cwl' ? warTag : war.opponent.tag + ':' + endTime;
    const incoming = war;
    return db.transaction(
      async (db) => {
        let war = incoming;
        // El log y la guerra en vivo pueden diferir unos segundos para el mismo enfrentamiento.
        const previous =
          kind === 'normal' && !archive
            ? await db.one(
                `SELECT * FROM history_wars WHERE clan_tag=? AND kind='normal' AND opponent_tag=?
              AND end_time BETWEEN ? AND ? ORDER BY (war_key=?) DESC LIMIT 1 FOR UPDATE`,
                clanTag,
                war.opponent.tag,
                new Date(Date.parse(endTime) - 600000).toISOString(),
                new Date(Date.parse(endTime) + 600000).toISOString(),
                originalKey,
              )
            : await db.one(
                'SELECT * FROM history_wars WHERE clan_tag=? AND kind=? AND war_key=? FOR UPDATE',
                clanTag,
                kind,
                originalKey,
              );
        const key = previous?.war_key ?? originalKey;
        if (archive && (!previous || previous.coverage === 'final' || previous.state !== 'warEnded'))
          return { saved: false };
        const limit = kind === 'cwl' ? 1 : (war.attacksPerMember ?? 2);
        war = {
          ...war,
          endTime: previous?.end_time ?? endTime,
          attacksPerMember: limit,
          state: summary ? 'warEnded' : war.state,
        };
        const roster = Array.isArray(war.clan.members) ? war.clan.members : null;
        const attacks = roster?.flatMap((member) => member.attacks ?? []) ?? [];
        let coverage = summary
          ? 'summary'
          : war.state === 'warEnded' &&
              war.teamSize > 0 &&
              roster?.length === war.teamSize &&
              Number.isFinite(war.clan.attacks) &&
              attacks.length === war.clan.attacks
            ? 'final'
            : 'partial';
        if (previous) {
          const old = JSON.parse(previous.payload);
          if (previous.coverage === 'final' && coverage !== 'final') return { saved: false, id: previous.id };
          if (summary && previous.coverage !== 'summary') {
            war = mergeWar(old, war);
            coverage = previous.coverage;
          } else if (previous.state === 'warEnded' && war.state !== 'warEnded') {
            war = mergeWar(war, old);
            coverage = previous.coverage === 'summary' ? 'partial' : previous.coverage;
          } else if (previous.coverage !== 'summary' && !summary) {
            if (previous.state === 'inWar' && war.state === 'preparation')
              return { saved: false, id: previous.id };
            const oldCount = (old.clan.members ?? []).reduce((n, member) => n + (member.attacks ?? []).length, 0);
            if (coverage !== 'final' && attacks.length < oldCount) return { saved: false, id: previous.id };
          }
          if (coverage === previous.coverage && (season == null || season === previous.season) &&
              (round == null || round === previous.round_number) && (warTag == null || warTag === previous.war_tag) &&
              isDeepStrictEqual(old, war)) return { saved: false, id: previous.id };
        }
        const now = Date.now(),
          analysis = coverage === 'summary' ? null : analyzeWar(war);

        const written = await db.run(
          `INSERT INTO history_wars(clan_tag,kind,war_key,war_tag,season,round_number,opponent_tag,opponent_name,state,end_time,start_time,team_size,attack_limit,outcome,coverage,payload,first_seen,last_seen) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE war_tag=COALESCE(VALUES(war_tag),war_tag),season=COALESCE(VALUES(season),season),round_number=COALESCE(VALUES(round_number),round_number),opponent_name=VALUES(opponent_name),state=VALUES(state),end_time=VALUES(end_time),start_time=COALESCE(VALUES(start_time),start_time),team_size=VALUES(team_size),attack_limit=VALUES(attack_limit),outcome=VALUES(outcome),coverage=VALUES(coverage),payload=VALUES(payload),last_seen=VALUES(last_seen)`,
          clanTag,
          kind,
          key,
          warTag,
          season,
          round,
          war.opponent.tag,
          war.opponent.name ?? war.opponent.tag,
          war.state,
          war.endTime,
          isoTime(war.startTime),
          war.teamSize ?? null,
          war.attacksPerMember ?? limit,
          resultOf(war),
          coverage,
          JSON.stringify(war),
          now,
          now,
        );
        const inserted = !previous && written.affectedRows === 1 && written.insertId > 0;
        let id = inserted ? written.insertId : previous?.id;
        if (!id) {
          // Otro proceso pudo insertar la guerra entre la lectura y el upsert.
          const row = await db.one(
            'SELECT id FROM history_wars WHERE clan_tag=? AND kind=? AND war_key=?', clanTag, kind, key,
          );
          id = row.id;
        }
        if (analysis) {
          if (!inserted) {
            await db.run('DELETE FROM history_members WHERE war_id=?', id);
            await db.run('DELETE FROM history_attacks WHERE war_id=?', id);
          }
          await insertRows(db, 'INSERT INTO history_members(war_id,tag,name,position,townhall,used,remaining)',
            analysis.members.map((member) => [
              id,
              member.tag,
              member.name,
              member.mapPosition ?? null,
              member.townhallLevel ?? null,
              member.used,
              member.remaining,
            ]));
          await insertRows(db, 'INSERT INTO history_attacks(war_id,attack_order,attacker_tag,defender_tag,defender_name,stars,destruction,duration)',
            analysis.attacks.map((attack) => [
              id,
              attack.order,
              attack.attackerTag ??
                war.clan.members.find((member) => member.attacks?.some((a) => a.order === attack.order))?.tag,
              attack.defenderTag ?? null,
              attack.defenderName ?? null,
              attack.stars,
              attack.destructionPercentage,
              attack.duration ?? null,
            ]));
        }
        return { saved: true, id };
      },
      { retries: 4 },
    );
  }
  async function recentLog(clanTag) {
    const row = await db.one('SELECT recent_entries FROM history_log_sync WHERE clan_tag=?', clanTag);
    return row ? JSON.parse(row.recent_entries) : [];
  }
  async function rememberLog(clanTag, entries) {
    await db.run(
      'INSERT INTO history_log_sync(clan_tag,recent_entries) VALUES(?,?) ON DUPLICATE KEY UPDATE recent_entries=VALUES(recent_entries)',
      clanTag, JSON.stringify(entries),
    );
  }
  async function finalRounds(clanTag, season) {
    const rounds = new Map();
    if (!season) return rounds;
    const rows = await db.all(
      `SELECT war_tag,round_number,payload FROM history_wars WHERE clan_tag=? AND kind='cwl'
       AND season=? AND coverage='final' AND state='warEnded'`, clanTag, season,
    );
    for (const row of rows) {
      const war = JSON.parse(row.payload);
      // Un registro puede tener todos nuestros ataques y todavía carecer de defensas.
      if ([war.clan, war.opponent].every((side) =>
        side.members?.length === war.teamSize &&
        side.members.reduce((sum, member) => sum + (member.attacks?.length ?? 0), 0) === side.attacks))
        rounds.set(row.war_tag, { number: row.round_number, war });
    }
    return rounds;
  }
  async function saveLeague(clanTag, result) {
    let saved = 0;
    if (result.mode !== 'live') return saved;
    for (const row of result.rounds ?? [])
      if (
        row.data && !row.fromHistory &&
        (
          await saveSnapshot({
            clanTag,
            kind: 'cwl',
            war: row.data,
            warTag: row.warTag,
            season: result.group?.season ?? null,
            round: row.number,
            mode: result.mode,
          })
        ).saved
      )
        saved++;
    return saved;
  }
  function where(clanTag, filters = {}) {
    const f = historyFilters(filters),
      params = [clanTag],
      parts = ['w.clan_tag=?'];
    if (f.kind !== 'all') {
      parts.push('w.kind=?');
      params.push(f.kind);
    }
    if (f.from) {
      parts.push('w.end_time>=?');
      params.push(f.from + 'T00:00:00.000Z');
    }
    if (f.to) {
      parts.push('w.end_time<?');
      params.push(new Date(new Date(f.to + 'T00:00:00.000Z').getTime() + 86400000).toISOString());
    }
    return { sql: parts.join(' AND '), params, filters: f };
  }
  const columns = `w.id,w.kind,w.season,w.round_number AS round,w.opponent_name AS opponentName,w.state,w.end_time AS endTime,w.outcome,w.coverage,w.team_size AS teamSize,w.last_seen AS lastSeen`;
  async function query(clanTag, filters = {}) {
    const q = where(clanTag, filters),
      limit = 20;
    const summary = await db.one(
      `SELECT COUNT(*) AS total,COALESCE(SUM(state='warEnded'),0) AS completed,COALESCE(SUM(coverage='final'),0) AS detailed,COALESCE(SUM(coverage='summary'),0) AS summaries,COALESCE(SUM(outcome='win'),0) AS wins,COALESCE(SUM(outcome='lose'),0) AS losses,COALESCE(SUM(outcome='tie'),0) AS ties FROM history_wars w WHERE ${q.sql}`,
      ...q.params,
    );
    const wars = (
      await db.all(
        `SELECT ${columns},w.payload FROM history_wars w WHERE ${q.sql} ORDER BY w.end_time DESC,w.id DESC LIMIT ${limit} OFFSET ${(q.filters.page - 1) * limit}`,
        ...q.params,
      )
    ).map(({ payload, ...row }) => {
      const war = JSON.parse(payload);
      return {
        ...row,
        stars: war.clan.stars ?? null,
        opponentStars: war.opponent.stars ?? null,
        destruction: war.clan.destructionPercentage ?? null,
      };
    });
    const members = (
      await db.all(
        `WITH filtered AS(SELECT w.* FROM history_wars w WHERE ${q.sql} AND w.coverage='final' AND w.state='warEnded'), attack_totals AS(SELECT a.war_id,a.attacker_tag,SUM(a.stars) AS stars,SUM(a.destruction) AS destruction,SUM(a.stars=3) AS triples FROM history_attacks a JOIN filtered f ON f.id=a.war_id GROUP BY a.war_id,a.attacker_tag), samples AS(SELECT m.*,f.attack_limit,COALESCE(a.stars,0) AS stars,COALESCE(a.destruction,0) AS destruction,COALESCE(a.triples,0) AS triples,ROW_NUMBER() OVER(PARTITION BY m.tag ORDER BY f.end_time DESC,f.id DESC) AS recent FROM history_members m JOIN filtered f ON f.id=m.war_id LEFT JOIN attack_totals a ON a.war_id=m.war_id AND a.attacker_tag=m.tag) SELECT tag,MAX(CASE WHEN recent=1 THEN name END) AS name,COUNT(*) AS wars,SUM(used) AS attacks,SUM(attack_limit) AS opportunities,SUM(remaining) AS missed,SUM(stars) AS stars,SUM(destruction) AS destruction,SUM(triples) AS triples FROM samples GROUP BY tag ORDER BY attacks DESC,stars DESC,name`,
        ...q.params,
      )
    ).map((row) => ({
      ...row,
      averageStars: row.attacks ? +(row.stars / row.attacks).toFixed(2) : null,
      averageDestruction: row.attacks ? +(row.destruction / row.attacks).toFixed(1) : null,
      usage: row.opportunities ? +((100 * row.attacks) / row.opportunities).toFixed(1) : null,
    }));
    const tracked = await db.one(
      'SELECT created_at,last_sync,warnings FROM tracked_clans WHERE clan_tag=?',
      clanTag,
    );
    return {
      wars,
      members,
      summary,
      filters: q.filters,
      pagination: {
        page: q.filters.page,
        pageSize: limit,
        total: summary.total,
        pages: Math.max(1, Math.ceil(summary.total / limit)),
      },
      tracking: tracked
        ? { since: tracked.created_at, lastSync: tracked.last_sync, warnings: JSON.parse(tracked.warnings) }
        : null,
    };
  }
  async function detail(clanTag, id) {
    const row = await db.one('SELECT * FROM history_wars WHERE clan_tag=? AND id=?', clanTag, id);
    if (!row) return null;
    const data = JSON.parse(row.payload);
    data.endTime = isoTime(data.endTime);
    return {
      id: row.id,
      kind: row.kind,
      coverage: row.coverage,
      season: row.season,
      round: row.round_number,
      data,
      analysis: row.coverage === 'summary' ? null : analyzeWar(data),
    };
  }
  async function timeline(clanTag, memberTag, filters = {}) {
    const q = where(clanTag, filters);
    return await db.all(
      `SELECT ${columns},m.name,m.used AS attacks,m.remaining AS missed,w.attack_limit AS opportunities,COALESCE(SUM(a.stars),0) AS stars,AVG(a.stars) AS averageStars,AVG(a.destruction) AS averageDestruction FROM history_wars w JOIN history_members m ON m.war_id=w.id LEFT JOIN history_attacks a ON a.war_id=w.id AND a.attacker_tag=m.tag WHERE ${q.sql} AND m.tag=? AND w.coverage='final' AND w.state='warEnded' GROUP BY w.id,m.tag ORDER BY w.end_time DESC,w.id DESC LIMIT 200`,
      ...q.params,
      memberTag,
    );
  }
  async function reputationTotals(clanTag) {
    return db.all(
      `SELECT a.attacker_tag AS tag, COUNT(*) AS attacks, SUM(a.stars=3) AS triples
       FROM history_attacks a JOIN history_wars w ON w.id=a.war_id
       WHERE w.clan_tag=? AND w.coverage='final' AND w.state='warEnded'
       GROUP BY a.attacker_tag`,
      clanTag,
    );
  }
  async function recentPerformance(clanTag, kind) {
    const q = where(clanTag, { kind });
    // La captura conserva los niveles de ambos equipos en la fecha de la guerra.
    const wars = await db.all(
      `SELECT w.id, w.attack_limit, w.payload FROM history_wars w
       WHERE ${q.sql} AND w.coverage='final' AND w.state='warEnded'
       ORDER BY w.end_time DESC, w.id DESC LIMIT 10`,
      ...q.params,
    );
    return wars.flatMap(({ id, attack_limit, payload }) => {
      const { clan, opponent } = JSON.parse(payload);
      const defenders = new Map((opponent?.members ?? []).map(m => [m.tag, warTownHall(m)]));
      const defenses = defensesByMember(clan, opponent);
      return clan.members.map(member => {
        const townHall = warTownHall(member);
        const attacks = [...(member.attacks ?? [])].sort((a, b) => a.order - b.order);
        return {
          warId: id, tag: member.tag, opportunities: attack_limit, attacks: attacks.length,
          defense: defenses.get(member.tag) ?? null,
          stars: attacks.reduce((total, attack) => total + attack.stars, 0),
          destruction: attacks.reduce((total, attack) => total + attack.destructionPercentage, 0),
          triples: attacks.filter(attack => attack.stars === 3).length,
          targets: attacks.map(({ defenderTag, stars }) => {
            const target = defenders.get(defenderTag);
            return { stars, difference: townHall && target ? target - townHall : null };
          }),
        };
      });
    });
  }
  async function pendingCwl(clanTag) {
    return (
      await db.all(
        "SELECT war_tag FROM history_wars WHERE clan_tag=? AND kind='cwl' AND coverage<>'final' AND end_time>? ORDER BY end_time DESC LIMIT 20",
        clanTag,
        new Date(Date.now() - 7 * 86400000).toISOString(),
      )
    ).map((row) => row.war_tag);
  }
  return {
    db,
    track,
    recentLog,
    rememberLog,
    finalRounds,
    syncStatus,
    saveSnapshot,
    saveLeague,
    query,
    detail,
    timeline,
    reputationTotals,
    recentPerformance,
    pendingCwl,
    tracked: async () =>
      (await db.all('SELECT clan_tag FROM tracked_clans ORDER BY created_at')).map((row) => row.clan_tag),
    close: async () => await db.close(),
  };
}
