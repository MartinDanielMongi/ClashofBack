import { prizeBoards, recordDonations, starBoard } from './prizes.js';
import { randomInt } from 'node:crypto';
import { insertRows } from './database/batch.js';

export function invalid(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}
export function title(value, max = 70) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\x00-\x1f]/.test(value))
    invalid('Ingresá un nombre de hasta ' + max + ' caracteres.');
  return value.trim();
}
export function layoutLink(value, th) {
  if (typeof value !== 'string' || value.length > 1500) invalid('Enlace inválido.');
  let url;
  try {
    url = new URL(value);
  } catch {
    invalid('Pegá un enlace de diseño de Clash of Clans.');
  }
  const id = url.searchParams.get('id') || '';
  if (
    url.origin !== 'https://link.clashofclans.com' ||
    url.username ||
    url.password ||
    !/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/?)?$/i.test(url.pathname) ||
    url.searchParams.get('action') !== 'OpenLayout' ||
    !id.trim() ||
    /[\s\x00-\x1f]/.test(id)
  )
    invalid('Usá el enlace oficial de compartir diseño con action=OpenLayout.');
  const level = id.match(/^TH(\d+):/i);
  if (level && Number(level[1]) !== th) invalid('El ayuntamiento elegido no coincide con el enlace.');
  return 'https://link.clashofclans.com/es?action=OpenLayout&id=' + encodeURIComponent(id);
}

export function createCommunity({ db, history, now = Date.now }) {
  async function observe(clan) {
    const roster = clan.memberList;
    if (
      !clan.tag ||
      !Array.isArray(roster) ||
      !roster.length ||
      roster.some((m) => !m.tag) ||
      new Set(roster.map((m) => m.tag)).size !== roster.length ||
      (Number.isInteger(clan.members) && clan.members !== roster.length)
    )
      return false;
    const at = now();
    await db.transaction(async (db) => {
      await recordDonations(db, clan, at);
      const rows = [...roster].sort((a, b) => a.tag.localeCompare(b.tag)).map((m) => {
        const count = Number.isSafeInteger(m.donations) && m.donations >= 0 ? m.donations : null;
        return [clan.tag, m.tag, at, 1, count, count ?? 0];
      });
      await insertRows(db, 'INSERT INTO reputation(clan,tag,joined,present,counter,donated)', rows, `
    ON DUPLICATE KEY UPDATE
     joined=CASE WHEN present=0 THEN VALUES(joined) ELSE joined END,
     donated=donated+CASE WHEN VALUES(counter) IS NULL THEN 0
       WHEN VALUES(counter)<counter THEN VALUES(counter) ELSE VALUES(counter)-COALESCE(counter,0) END,
     counter=COALESCE(VALUES(counter),counter),present=1`);
      await db.run(
        'UPDATE reputation SET present=0 WHERE clan=? AND present=1 AND tag NOT IN (' + roster.map(() => '?').join(',') + ')',
        clan.tag,
        ...roster.map((m) => m.tag),
      );
    });
    return true;
  }

  async function ranking(clan) {
    if (!(await observe(clan))) invalid('La lista de miembros está incompleta. Actualizá el panel.', 503);
    return observedRanking(clan);
  }

  async function observedRanking(clan) {
    const records = new Map(
      (await db.all('SELECT * FROM reputation WHERE clan=? AND present=1', clan.tag)).map((r) => [r.tag, r]),
    );
    const totals = history?.reputationTotals
      ? await history.reputationTotals(clan.tag)
      : (await history?.query(clan.tag))?.members ?? [];
    const wars = new Map(totals.map((m) => [m.tag, m]));
    return clan.memberList
      .map(({ name, tag }) => {
        const { joined, donated } = records.get(tag);
        const days = Math.max(0, Math.floor((now() - joined) / 86400000));
        const { attacks = 0, triples = 0 } = wars.get(tag) ?? {};
        return {
          name,
          tag,
          days,
          joined,
          donated,
          attacks,
          triples,
          points: days + Math.floor(donated / 100) + attacks * 2 + triples * 3,
        };
      })
      .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name, 'es'));
  }
  async function saveBase(clan, { th, kind, title: label, url }) {
    if (
      !Number.isInteger(th) ||
      th < 1 ||
      th > 30 ||
      !['Guerra', 'CWL', 'Trofeos', 'Recursos', 'Otra'].includes(kind)
    )
      invalid('Revisá el ayuntamiento y la categoría.');
    const result = await db.run(
      'INSERT INTO layouts(clan,th,kind,title,url,created) VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id',
      clan,
      th,
      kind,
      title(label),
      layoutLink(url, th),
      now(),
    );
    if (!result.affectedRows) invalid('Esa base ya está guardada.', 409);
  }
  async function removeBase(clan, id) {
    if (!(await db.run('DELETE FROM layouts WHERE id=? AND clan=?', id, clan)).affectedRows)
      invalid('Base no encontrada.', 404);
  }
  async function boards(clan, ranking) {
    return prizeBoards(db, clan, ranking, now());
  }

  async function draw(clan, ranking, input, currentBoards) {
    const { title: label, minimum = 0, tags, method = 'reputation', top } = input;
    const name = title(label);
    const manual = input.manual === true;
    if (manual && method !== 'stars') invalid('La selección manual requiere guerras elegidas.');
    let pool, rules;
    if (method === 'reputation') {
      if (!Number.isSafeInteger(minimum) || minimum < 0) invalid('Reputación mínima inválida.');
      pool = ranking.filter((m) => m.points >= minimum).map(({ name, tag, points }) => ({ name, tag, points }));
    } else {
      if (!['stars', 'stars5', 'stars6', 'donations'].includes(method)) invalid('Método de sorteo inválido.');
      if (!manual && (!Number.isInteger(top) || top < 1 || top > 50)) invalid('Elegí entre 1 y 50 puestos.');
      const available = currentBoards ?? (await boards(clan, ranking));
      let board = available[method];
      if (method === 'stars') {
        const ids = input.warIds;
        if (!Array.isArray(ids) || !ids.length || ids.some((id) => !Number.isSafeInteger(id)))
          invalid('Elegí las guerras del recuento.');
        const requested = new Set(ids);
        const selected = available.wars.filter((w) => requested.has(w.id));
        if (selected.length !== ids.length) invalid('Hay guerras repetidas o ajenas al clan.', 409);
        board = starBoard(selected, ids.length, ranking);
      }
      if (!board.ready) invalid('Todavía faltan datos para este sorteo.', 409);
      if (manual) {
        if (!Array.isArray(tags) || !tags.length || new Set(tags).size !== tags.length)
          invalid('Elegí participantes sin repetir jugadores.');
        const selected = new Set(tags);
        pool = board.participants.filter((m) => selected.has(m.tag));
        if (pool.length !== tags.length)
          invalid('Solo se puede incluir a quienes jugaron las guerras elegidas.', 409);
      } else {
        const cutoff = board.entries[top - 1]?.points ?? 1;
        pool = board.entries.filter((m) => m.points >= cutoff);
      }
      if (
        (method !== 'stars' && input.periodKey !== JSON.stringify(board.period)) ||
        !Array.isArray(input.scores) ||
        input.scores.length !== pool.length ||
        !Array.isArray(tags) ||
        pool.some((m) => m.points !== input.scores[tags.indexOf(m.tag)])
      )
        invalid('Cambió la clasificación. Actualizá la lista antes de sortear.', 409);
      rules = { method, ...(manual ? { manual: true } : { top }), period: board.period };
    }
    if (!pool.length) invalid('No hay participantes que cumplan el requisito.');
    if (!Array.isArray(tags) || tags.length !== pool.length || !pool.every((m) => tags.includes(m.tag)))
      invalid('Cambió la lista de participantes. Actualizá el panel antes de sortear.', 409);
    const winner = pool[randomInt(pool.length)];
    const result = await db.run(
      'INSERT INTO prize_draws(clan,title,minimum,participants,winner,created) VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id',
      clan,
      name,
      rules ? 0 : minimum,
      JSON.stringify(rules ? { rules, entries: pool } : pool),
      winner.tag,
      now(),
    );
    if (!result.affectedRows) invalid('Ya se sorteó un pase con ese nombre.', 409);
  }
  async function delivered(clan, id) {
    if (
      !(
        await db.run(
          'UPDATE prize_draws SET delivered=? WHERE id=? AND clan=? AND delivered IS NULL',
          now(),
          id,
          clan,
        )
      ).affectedRows
    )
      invalid('Sorteo inexistente o ya entregado.', 409);
  }
  async function list(clan) {
    return {
      bases: await db.all('SELECT * FROM layouts WHERE clan=? ORDER BY th DESC,id DESC', clan),
      draws: (await db.all('SELECT * FROM prize_draws WHERE clan=? ORDER BY id DESC', clan)).map((row) => {
        const stored = JSON.parse(row.participants);
        return {
          ...row,
          participants: Array.isArray(stored) ? stored : stored.entries,
          rules: stored.rules ?? null,
        };
      }),
    };
  }
  return { observe, ranking, observedRanking, boards, saveBase, removeBase, draw, delivered, list };
}
