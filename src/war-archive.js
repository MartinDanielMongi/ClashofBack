import { isoTime } from './history.js';

// Solo completar resultados oficiales ya existentes del mismo clan. El archivo puede
// redondear el segundo de cierre o conservar la hora previa a un mantenimiento.
export function verifiedArchiveWar(summary, record) {
  const tag = summary.clan?.tag;
  if (!tag || record?.state !== 'warEnded' || !record.clan || !record.opponent) return null;
  const [ours, theirs] = record.clan.tag === tag ? [record.clan, record.opponent] : [record.opponent, record.clan];
  const timestamp = isoTime(record.endTime);
  const end = isoTime(summary.endTime);
  if (
    !timestamp ||
    !end ||
    Math.abs(Date.parse(end) - Date.parse(timestamp)) > 600000 ||
    record.teamSize !== summary.teamSize ||
    record.attacksPerMember !== (summary.attacksPerMember ?? 2) ||
    ours.attacks !== summary.clan.attacks
  )
    return null;
  for (const [side, expected] of [
    [ours, summary.clan],
    [theirs, summary.opponent],
  ]) {
    if (
      side.tag !== expected?.tag ||
      side.stars !== expected.stars ||
      !Number.isFinite(side.destructionPercentage) ||
      !Number.isFinite(expected.destructionPercentage) ||
      Math.abs(side.destructionPercentage - expected.destructionPercentage) > 0.01 ||
      !Array.isArray(side.members) ||
      side.members.length !== summary.teamSize ||
      side.members.some(
        (m) => !m || typeof m.name !== 'string' || m.name.length > 255 || !/^#[0289PYLQGRJCUV]{3,15}$/.test(m.tag),
      ) ||
      new Set(side.members.map((m) => m.tag)).size !== summary.teamSize
    )
      return null;
  }
  const orders = new Set(),
    best = new Map();
  const defenders = new Set(theirs.members.map((m) => m.tag));
  for (const m of ours.members) {
    const attacks = m.attacks ?? [];
    if (!Array.isArray(attacks) || attacks.length > record.attacksPerMember) return null;
    for (const a of attacks) {
      if (
        a?.attackerTag !== m.tag ||
        !defenders.has(a.defenderTag) ||
        !Number.isInteger(a.order) ||
        a.order < 1 ||
        orders.has(a.order) ||
        !Number.isInteger(a.stars) ||
        a.stars < 0 ||
        a.stars > 3 ||
        !Number.isFinite(a.destructionPercentage) ||
        a.destructionPercentage < 0 ||
        a.destructionPercentage > 100
      )
        return null;
      orders.add(a.order);
      best.set(a.defenderTag, Math.max(best.get(a.defenderTag) ?? 0, a.stars));
    }
  }
  if (orders.size !== ours.attacks || [...best.values()].reduce((a, b) => a + b, 0) !== ours.stars) return null;
  return {
    ...summary,
    state: 'warEnded',
    endTime: end,
    startTime: isoTime(record.startTime) ?? summary.startTime,
    detailSource: 'ClashKing',
    clan: { ...summary.clan, members: ours.members },
    opponent: { ...summary.opponent, members: theirs.members },
  };
}

export async function recoverWars(history, clanTag, archiveFetch, { dryRun = false } = {}) {
  const rows = await history.db.all(
    "SELECT payload FROM history_wars WHERE clan_tag=? AND kind='normal' AND state='warEnded' AND coverage<>'final' ORDER BY end_time DESC LIMIT 200",
    clanTag,
  );
  if (!rows.length) return 0;
  // Nunca usar aquí el cliente autenticado de Supercell.
  const response = await archiveFetch(
    'https://api.clashk.ing/v2/clan/' + encodeURIComponent(clanTag) + '/wars?limit=200',
    { signal: AbortSignal.timeout(18000), redirect: 'error' },
  );
  if (!response.ok) throw Error('Archivo no disponible');
  const { items } = await response.json();
  if (!Array.isArray(items)) throw Error('Archivo inválido');
  let saved = 0;
  for (const { payload } of rows) {
    const summary = JSON.parse(payload);
    if (summary.clan?.tag !== clanTag) continue;
    for (const record of items) {
      const war = verifiedArchiveWar(summary, record);
      if (!war) continue;
      if (dryRun || (await history.saveSnapshot({ clanTag, kind: 'normal', war, archive: true })).saved) saved++;
      break;
    }
  }
  return saved;
}
