import { analyzeWar } from './war.js';
import { discordContext } from './vault.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
const windowMs = 2 * 60 * 60 * 1000;
const validId = value => typeof value === 'string' && /^[1-9]\d{16,19}$/.test(value)
  && BigInt(value) <= 18446744073709551615n;

function webhookUrl(value) {
  const match = typeof value === 'string' &&
    /^https:\/\/discord\.com\/api\/(?:v10\/)?webhooks\/(\d{17,20})\/([\w.-]{40,180})$/.exec(value.trim());
  if (!match || !validId(match[1])) throw fail(400, 'Copiá la URL completa del webhook desde Discord.');
  return `https://discord.com/api/v10/webhooks/${match[1]}/${match[2]}`;
}

function payload(war, row, ids, remaining) {
  // Solo se permiten las menciones generadas a partir de los IDs asociados.
  const clean = name => String(name).replace(/[@<>*_~`|\\\r\n]/g, '').slice(0, 60);
  const title = row.kind === 'cwl' ? (row.round_number ? 'CWL · Ronda ' + row.round_number : 'CWL') : 'Guerra normal';
  const minutes = Math.ceil(remaining / 60000);
  const time = [minutes >= 60 && Math.floor(minutes / 60) + ' h', minutes % 60 && minutes % 60 + ' min']
    .filter(Boolean).join(' ');
  const score = [war.clan.stars, war.opponent.stars].every(Number.isFinite)
    ? ` · ⭐ ${war.clan.stars} - ${war.opponent.stars}` : '';
  const content = [
    `⚔️ **${title} · ${clean(war.clan.name)} vs. ${clean(war.opponent.name)}**`,
    `⏳ Quedan ${time}${score}`,
    '',
    ids.map(id => `<@${id}>`).join(' '),
    ids.length === 1 ? '¡No te olvides de atacar!' : '¡No se olviden de atacar!',
  ].join('\n');
  return { content, allowed_mentions: { parse: [], users: ids } };
}

export function createDiscordReminders({ db, freshWar, now, discordFetch = fetch }) {
  async function discord(webhook, body) {
    const url = webhookUrl(webhook);
    try {
      const response = await discordFetch(url + (body ? '?wait=true' : ''), {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
      if (response.ok) return await response.json();
    } catch {
      // Los errores del cliente HTTP pueden contener la URL privada.
    }
    throw fail(502, body ? 'Discord no confirmó el envío. Revisá el canal antes de repetirlo.'
      : 'No se pudo verificar el webhook. Revisá la URL y los permisos en Discord.');
  }

  async function connect(tag, value) {
    const url = webhookUrl(value);
    const hook = await discord(url);
    if (hook?.type !== 1 || !validId(hook.channel_id) || !validId(hook.guild_id))
      throw fail(400, 'Usá un webhook de un canal de texto de tu servidor.');
    await db.run(
      `INSERT INTO protected_channels(clan_tag,webhook,channel_id) VALUES(?,?,?)
       ON DUPLICATE KEY UPDATE webhook=VALUES(webhook),channel_id=VALUES(channel_id),automatic=0`,
      tag, db.vault.seal(discordContext(tag), url), hook.channel_id,
    );
  }
  async function setAutomatic(tag, enabled) {
    if (typeof enabled !== 'boolean') throw fail(400, 'Indicá si querés activar el aviso automático.');
    if (!(await db.one('SELECT 1 FROM protected_channels WHERE clan_tag=?', tag)))
      throw fail(409, 'Primero conectá un canal de Discord.');
    await db.run('UPDATE protected_channels SET automatic=? WHERE clan_tag=?', enabled ? 1 : 0, tag);
  }
  async function saveMember(tag, member, id) {
    if (!validId(id)) throw fail(400, 'Usá el ID numérico de usuario de Discord.');
    await db.run(
      `INSERT INTO discord_members(clan_tag,member_tag,discord_id) VALUES(?,?,?)
       ON DUPLICATE KEY UPDATE discord_id=VALUES(discord_id)`, tag, member, id,
    );
  }
  const members = tag => db.all(
    'SELECT member_tag AS tag, discord_id AS discordId FROM discord_members WHERE clan_tag=? ORDER BY member_tag', tag,
  );
  async function list(tag) {
    const channel = await db.one('SELECT channel_id AS channelId,automatic FROM protected_channels WHERE clan_tag=?', tag);
    const alerts = await db.all(
      `SELECT a.war_id AS warId,a.sent_at AS sentAt,a.last_error AS error,a.automatic_used AS automaticUsed
       FROM discord_alerts a JOIN history_wars w ON w.id=a.war_id
       WHERE w.clan_tag=? AND w.state='inWar' AND w.end_time>?`, tag, new Date(now()).toISOString(),
    );
    return { channelId: channel?.channelId ?? null, automatic: !!channel?.automatic, members: await members(tag), alerts };
  }

  async function send(tag, warId, { automatic = false, channelId } = {}) {
    if (!Number.isSafeInteger(warId) || warId < 1) throw fail(400, 'Guerra inválida.');
    const row = await db.one(
      `SELECT id,kind,clan_tag,war_tag,opponent_tag,end_time,round_number FROM history_wars
       WHERE clan_tag=? AND id=? AND state='inWar' AND end_time>?`, tag, warId, new Date(now()).toISOString(),
    );
    if (!row) throw fail(409, 'La guerra ya no está activa en tu clan.');
    const war = await freshWar(row);
    const byTag = new Map((await members(tag)).map(m => [m.tag, m.discordId]));
    const remaining = Date.parse(row.end_time) - now();
    if (war.state !== 'inWar' || remaining <= 0 || (automatic && remaining > windowMs))
      throw fail(409, 'La guerra no está en el período de envío.');
    const ids = [...new Set(analyzeWar(war).pending.map(m => byTag.get(m.tag)).filter(Boolean))];
    if (!ids.length) throw fail(409, 'Ya no quedan jugadores con ataques pendientes y Discord vinculado.');

    // Reservar antes del POST evita duplicados entre procesos, incluso si Discord tarda en contestar.
    const channel = await db.one('SELECT webhook,channel_id,automatic FROM protected_channels WHERE clan_tag=?', tag);
    if (!channel || (automatic && !channel.automatic)) throw fail(409, 'Discord no está habilitado para este envío.');
    if (!automatic && channelId !== channel.channel_id)
      throw fail(409, 'El canal de Discord cambió. Revisalo antes de enviar.');
    await db.run('INSERT INTO discord_alerts(war_id) VALUES(?) ON DUPLICATE KEY UPDATE war_id=war_id', warId);
    const claimedAt = now();
    const claim = await db.run(
      `UPDATE discord_alerts SET attempted_at=?,last_error=NULL,automatic_used=GREATEST(automatic_used,?)
       WHERE war_id=? AND (attempted_at IS NULL OR attempted_at<=?) AND (automatic_used=0 OR ?=0)`,
      claimedAt, remaining <= windowMs ? 1 : 0, warId, claimedAt - 60000, automatic ? 1 : 0,
    );
    if (!claim.affectedRows) throw fail(409, 'Ya se solicitó este aviso. Esperá un minuto para repetirlo.');
    try {
      const message = await discord(db.vault.open(discordContext(tag), channel.webhook), payload(war, row, ids, remaining));
      if (!message?.id) throw fail(502, 'Discord no confirmó el envío. Revisá el canal.');
    } catch (error) {
      await db.run('UPDATE discord_alerts SET last_error=? WHERE war_id=?', error.message, warId);
      throw error;
    }
    await db.run('UPDATE discord_alerts SET sent_at=? WHERE war_id=?', now(), warId);
    return { mentions: ids.length };
  }

  async function tick(linkedClans) {
    const due = await db.all(
      `SELECT w.id,w.clan_tag FROM protected_channels c JOIN history_wars w ON w.clan_tag=c.clan_tag
       LEFT JOIN discord_alerts a ON a.war_id=w.id
       WHERE c.automatic=1 AND w.state='inWar' AND w.end_time>? AND w.end_time<=?
         AND COALESCE(a.automatic_used,0)=0
         AND EXISTS (SELECT 1 FROM history_members m JOIN discord_members d ON d.member_tag=m.tag
                     WHERE m.war_id=w.id AND m.remaining>0 AND d.clan_tag=w.clan_tag)`,
      new Date(now()).toISOString(), new Date(now() + windowMs).toISOString(),
    );
    for (const row of due) {
      if (!linkedClans.includes(row.clan_tag)) continue;
      try {
        await send(row.clan_tag, row.id, { automatic: true });
      } catch (error) {
        // La verificación de guerra se reintenta. Un POST incierto solo se repite manualmente.
        if (error.status !== 409) console.warn('No se pudo completar un recordatorio de Discord.');
      }
    }
  }

  return {
    list, connect, setAutomatic, saveMember, send, tick,
    disconnect: tag => db.run('DELETE FROM protected_channels WHERE clan_tag=?', tag),
    removeMember: (tag, member) => db.run('DELETE FROM discord_members WHERE clan_tag=? AND member_tag=?', tag, member),
  };
}
