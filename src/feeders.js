// El rol y el acceso al panel siempre se verifican en el clan principal.
export async function feederRosters(db, clanTag, read, update) {
  const changing = update !== undefined;
  const stored = await db.one('SELECT tags FROM prize_feeders WHERE clan=?', clanTag);
  const tags = changing ? update : JSON.parse(stored?.tags ?? '[]');
  if (
    !Array.isArray(tags) ||
    tags.some((t) => typeof t !== 'string' || !/^#[0289PYLQGRJCUV]{3,15}$/.test(t) || t === clanTag) ||
    new Set(tags).size !== tags.length
  )
    throw Object.assign(
      Error('Revisá los tags de las canteras. Deben ser distintos al del clan y no repetirse.'),
      { status: 400 },
    );
  const clans = [];
  for (const tag of tags) {
    try {
      const data = await read('clans/' + encodeURIComponent(tag));
      if (
        data?.tag !== tag ||
        !Array.isArray(data.memberList) ||
        (data.members != null && data.members !== data.memberList.length)
      )
        throw Object.assign(Error('No se pudo comprobar la cantera ' + tag + '.'), { status: 503 });
      clans.push({ tag, name: data.name, players: data.memberList.map((m) => m.tag) });
    } catch (error) {
      if (changing) throw error;
      clans.push({ tag, unavailable: true });
    }
  }
  if (changing)
    await db.run(
      'INSERT INTO prize_feeders(clan,tags) VALUES(?,?) ON DUPLICATE KEY UPDATE tags=VALUES(tags)',
      clanTag,
      JSON.stringify(tags),
    );
  return clans;
}
