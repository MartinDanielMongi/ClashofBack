import { isoTime } from './history.js';
import { phoneContext } from './vault.js';
import { analyzeWar } from './war.js';
import { createDiscordReminders } from './discord-reminders.js';
import { insertRows } from './database/batch.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
export function normalizeWhatsAppPhone(value) {
  if (typeof value !== 'string' || value.length > 40 || !/^[+\d\s().-]+$/.test(value)) return '';
  const raw = value.trim();
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('549')) {
  } else if (digits.startsWith('54')) digits = '549' + digits.slice(2).replace(/^0/, '');
  else if (!raw.startsWith('+')) {
    digits = digits.replace(/^0/, '');
    if (digits.length === 10) digits = '549' + digits;
  }
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : '';
}
const defaultText = 'Hola {jugador}, quedan {tiempo} para terminar la guerra y todavía no atacaste.';
const partialText = 'Hola {jugador}, quedan {tiempo} para terminar la guerra y te falta un ataque.';
const maxLength = 800;

export function reminderText({ template, name, clanName, opponentName, kind, round, endTime, now = Date.now(),
  attacksUsed = 0, attacksLeft = kind === 'cwl' ? 1 : 2 }) {
  const minutes = Math.ceil((new Date(endTime).getTime() - now) / 60000);
  const remaining =
    minutes >= 60
      ? `${Math.floor(minutes / 60)} h${minutes % 60 ? ' ' + (minutes % 60) + ' min' : ''}`
      : `${minutes} min`;
  const fields = {
    jugador: name,
    clan: clanName,
    rival: opponentName,
    tiempo: remaining,
    pendientes: attacksLeft,
    guerra: kind === 'cwl' ? (round ? 'la ronda ' + round + ' de CWL' : 'la ronda de CWL') : 'la guerra normal',
  };
  const text = template ?? (attacksUsed > 0 ? partialText : defaultText);
  return text.replace(/\{(jugador|clan|rival|tiempo|guerra|pendientes)\}/g, (_, key) => fields[key]);
}
export function createReminderStore({ history, now = Date.now }) {
  const db = history.db;
  async function ensure(tag) {
    await db.run(
      'INSERT INTO reminder_settings(clan_tag) VALUES(?) ON DUPLICATE KEY UPDATE clan_tag=clan_tag',
      tag,
    );
  }
  async function settings(tag) {
    await ensure(tag);
    return await db.one(
      'SELECT enabled,last_checked AS lastChecked,last_error AS lastError FROM reminder_settings WHERE clan_tag=?',
      tag,
    );
  }
  async function setEnabled(tag, enabled) {
    await ensure(tag);
    await db.run('UPDATE reminder_settings SET enabled=? WHERE clan_tag=?', enabled ? 1 : 0, tag);
  }
  async function getTemplate(tag) {
    const row = await db.one('SELECT message_text FROM reminder_templates WHERE clan_tag=?', tag);
    return { text: row?.message_text ?? defaultText, defaultText, partialText, maxLength };
  }
  async function saveTemplate(tag, value) {
    if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() || value.length > maxLength)
      throw fail(400, `Escribí un mensaje de hasta ${maxLength} caracteres.`);
    const text = value.trim();
    if (text === defaultText) {
      await db.run('DELETE FROM reminder_templates WHERE clan_tag=?', tag);
    } else {
      await db.run(
        'INSERT INTO reminder_templates(clan_tag,message_text) VALUES(?,?) ON DUPLICATE KEY UPDATE message_text=VALUES(message_text)',
        tag, text,
      );
    }
    return { text, defaultText, partialText, maxLength };
  }
  async function contact(tag, member) {
    const row = await db.one(
      'SELECT member_tag AS tag,phone FROM protected_contacts WHERE clan_tag=? AND member_tag=?',
      tag,
      member,
    );
    return row && revealContact(tag, row);
  }
  function revealContact(tag, row) {
    return { tag: row.tag, phone: db.vault.open(phoneContext(tag, row.tag), row.phone) };
  }
  async function saveContact(tag, member, phone) {
    const normalized = normalizeWhatsAppPhone(phone);
    if (!normalized)
      throw fail(400, 'Ingresá un teléfono válido con código de país, o un celular argentino con código de área.');
    await ensure(tag);
    await db.run(
      'INSERT INTO protected_contacts VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE phone=VALUES(phone),updated_at=VALUES(updated_at)',
      tag,
      member,
      db.vault.seal(phoneContext(tag, member), normalized),
      now(),
    );
  }
  async function removeContact(tag, member) {
    await db.run('DELETE FROM protected_contacts WHERE clan_tag=? AND member_tag=?', tag, member);
    await db.run(
      "UPDATE war_reminders SET status='cancelled' WHERE clan_tag=? AND member_tag=? AND status='ready'",
      tag,
      member,
    );
  }
  async function due(tag, { onlyMissing = false } = {}) {
    const current = new Date(now()).toISOString();
    // El historial ya actualiza los ataques. En segundo plano solo hace falta preparar avisos nuevos.
    const missing = onlyMissing ? `AND NOT EXISTS (
      SELECT 1 FROM war_reminders r
      WHERE r.war_id=w.id AND r.member_tag=m.tag AND r.status='ready'
    )` : '';
    return await db.all(
      `SELECT w.id,w.kind,w.war_tag,w.clan_tag,w.opponent_tag,w.end_time,w.round_number
       FROM history_wars w
       WHERE w.clan_tag=? AND w.end_time>?
         AND (w.state='inWar' OR (w.state='preparation' AND w.start_time<=?))
         AND EXISTS (
           SELECT 1 FROM history_members m
           JOIN protected_contacts c ON c.member_tag=m.tag
           WHERE m.war_id=w.id AND m.remaining>0 AND c.clan_tag=w.clan_tag ${missing}
         )
       ORDER BY w.end_time`,
      tag,
      current,
      current,
    );
  }
  async function apply(warRow, war) {
    const end = isoTime(war.endTime),
      remaining = end ? new Date(end).getTime() - now() : -1;
    if (war.state !== 'inWar' || remaining <= 0) {
      await db.run(
        'UPDATE war_reminders SET status=? WHERE war_id=?',
        remaining <= 0 ? 'expired' : 'cancelled',
        warRow.id,
      );
      return;
    }
    const members = analyzeWar(war).pending;
    await db.transaction(async (tx) => {
      const contacts = new Set((await tx.all(
        'SELECT member_tag FROM protected_contacts WHERE clan_tag=?', warRow.clan_tag,
      )).map((row) => row.member_tag));
      const ready = members.filter((m) => contacts.has(m.tag));
      const except = ready.length ? ' AND member_tag NOT IN (' + ready.map(() => '?').join(',') + ')' : '';
      await tx.run(
        "UPDATE war_reminders SET status='cancelled' WHERE war_id=? AND status='ready'" + except,
        warRow.id, ...ready.map((m) => m.tag),
      );
      const at = now();
      await insertRows(tx,
        'INSERT INTO war_reminders(war_id,clan_tag,member_tag,member_name,clan_name,end_time,status,created_at)',
        ready.map((m) => [warRow.id, warRow.clan_tag, m.tag, m.name, war.clan.name, end, 'ready', at]),
        " ON DUPLICATE KEY UPDATE status='ready',member_name=VALUES(member_name),clan_name=VALUES(clan_name),end_time=VALUES(end_time)",
      );
    }, { retries: 2 });
  }
  async function expire() {
    await db.run(
      "UPDATE war_reminders SET status='expired' WHERE status='ready' AND end_time<=?",
      new Date(now()).toISOString(),
    );
  }
  async function list(tag) {
    await expire();
    // El historial también permite mostrar a quienes aún no tienen teléfono o aviso preparado.
    const pending = await db.all(
      `SELECT w.id AS warId, w.kind, w.round_number AS round, w.opponent_name AS opponentName,
              w.end_time AS endTime, m.tag AS memberTag, m.name AS memberName,
              m.used AS attacksUsed, m.remaining AS attacksLeft, w.attack_limit AS attackLimit,
              r.id, r.last_opened AS lastOpened, r.clan_name AS clanName
       FROM history_wars w JOIN history_members m ON m.war_id=w.id
       LEFT JOIN protected_contacts c ON c.clan_tag=w.clan_tag AND c.member_tag=m.tag
       LEFT JOIN war_reminders r ON r.war_id=w.id AND r.member_tag=c.member_tag AND r.status='ready'
       WHERE w.clan_tag=? AND w.state='inWar' AND w.end_time>? AND m.remaining>0
       ORDER BY w.end_time,m.name`,
      tag,
      new Date(now()).toISOString(),
    );
    return {
      settings: await settings(tag),
      template: await getTemplate(tag),
      contacts: (await db.all(
        'SELECT member_tag AS tag,phone FROM protected_contacts WHERE clan_tag=? ORDER BY member_tag',
        tag,
      )).map(row => revealContact(tag, row)),
      reminders: pending.filter(row => row.id != null),
      preview: pending.filter(row => row.id == null),
    };
  }
  async function job(tag, id) {
    return await db.one(
      `SELECT r.*,w.kind,w.round_number,w.war_tag,w.opponent_tag,t.message_text
       FROM war_reminders r JOIN history_wars w ON w.id=r.war_id
       LEFT JOIN reminder_templates t ON t.clan_tag=r.clan_tag
       WHERE r.clan_tag=? AND r.id=?`,
      tag,
      id,
    );
  }
  async function checked(tag, error = null) {
    await ensure(tag);
    await db.run('UPDATE reminder_settings SET last_checked=?,last_error=? WHERE clan_tag=?', now(), error, tag);
  }
  return {
    db,
    settings,
    setEnabled,
    saveTemplate,
    contact,
    saveContact,
    removeContact,
    due,
    apply,
    list,
    job,
    checked,
    expire,
    opened: async (tag, id) =>
      await db.run('UPDATE war_reminders SET last_opened=? WHERE clan_tag=? AND id=?', now(), tag, id),
  };
}
export function createReminderEngine({
  history,
  store,
  listClans = async () => await history.tracked(),
  apiFetch = fetch,
  discordFetch = fetch,
  token = () => process.env.COC_API_TOKEN,
  now = Date.now,
  intervalMs = 60000,
}) {
  const pending = new Map(),
    lastChecks = new Map();
  let timer,
    starting,
    running = false;
  async function freshWar(row) {
    if (!token()) throw fail(503, 'Los recordatorios requieren la API real de Clash of Clans.');
    const path =
      row.kind === 'cwl'
        ? 'clanwarleagues/wars/' + encodeURIComponent(row.war_tag)
        : 'clans/' + encodeURIComponent(row.clan_tag) + '/currentwar';
    let response;
    try {
      response = await apiFetch('https://api.clashofclans.com/v1/' + path, {
        cache: 'reload',
        headers: { Authorization: 'Bearer ' + token() },
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw fail(503, 'No se pudo verificar quién tiene ataques pendientes.');
    }
    if (!response.ok)
      throw fail(503, 'Supercell no permitió verificar los ataques. Revisá el registro público y la conexión.');
    let war = await response.json();
    if (war.opponent?.tag === row.clan_tag) war = { ...war, clan: war.opponent, opponent: war.clan };
    if (
      war.clan?.tag !== row.clan_tag ||
      war.opponent?.tag !== row.opponent_tag ||
      isoTime(war.endTime) !== row.end_time
    )
      throw fail(409, 'La guerra cambió. Actualizá los recordatorios.');
    if (war.state === 'inWar') {
      const members = war.clan.members;
      if (
        !Array.isArray(members) ||
        members.length !== war.teamSize ||
        !Number.isFinite(war.clan.attacks) ||
        members.reduce((n, member) => n + (member.attacks ?? []).length, 0) !== war.clan.attacks
      )
        throw fail(503, 'Faltan datos para verificar los ataques de esta guerra.');
    }
    war = { ...war, attacksPerMember: row.kind === 'cwl' ? 1 : (war.attacksPerMember ?? 2) };
    await history.saveSnapshot({
      clanTag: row.clan_tag,
      kind: row.kind,
      war,
      warTag: row.war_tag,
      round: row.round_number,
      mode: 'live',
    });
    return war;
  }
  async function checkClan(tag, { force = false, background = false } = {}) {
    if (pending.has(tag)) return pending.get(tag);

    if (!force && now() - (lastChecks.get(tag) ?? 0) < 45000) return;
    const task = (async () => {
      if (!(await store.settings(tag)).enabled) return;
      await store.expire();
      const wars = await store.due(tag, { onlyMissing: background });
      if (background && !wars.length) return;
      lastChecks.set(tag, now());
      const errors = [];
      for (const row of wars)
        try {
          const war = await freshWar(row);
          await store.apply(row, war);
        } catch (error) {
          errors.push(error.status ? error.message : 'No se pudo actualizar el recordatorio.');
        }
      await store.checked(tag, errors.join(' ') || null);
    })();
    pending.set(tag, task);
    try {
      return await task;
    } finally {
      pending.delete(tag);
    }
  }
  async function link(tag, id) {
    if (!(await store.settings(tag)).enabled) throw fail(409, 'Los recordatorios están desactivados.');
    const row = await store.job(tag, id);
    if (!row) throw fail(404, 'Recordatorio no encontrado.');
    const war = await freshWar(row);
    await store.apply({ ...row, id: row.war_id }, war);
    const end = new Date(isoTime(war.endTime)).getTime(),
      remaining = end - now();
    if (war.state !== 'inWar' || remaining <= 0) throw fail(409, 'La guerra no está activa.');
    const member = analyzeWar(war).pending.find(m => m.tag === row.member_tag);
    if (!member) throw fail(409, 'Este miembro ya no tiene ataques pendientes.');
    const contact = await store.contact(tag, row.member_tag);
    if (!contact) throw fail(409, 'El miembro no tiene teléfono guardado.');
    const message = reminderText({
      template: row.message_text,
      attacksUsed: member.used,
      attacksLeft: member.remaining,
      name: member.name,
      clanName: war.clan.name,
      opponentName: war.opponent.name || war.opponent.tag,
      kind: row.kind,
      round: row.round_number,
      endTime: isoTime(war.endTime),
      now: now(),
    });
    await store.opened(tag, id);
    return {
      href: 'https://wa.me/' + contact.phone + '?text=' + encodeURIComponent(message),
      message,
      memberName: member.name,
      expiresAt: Math.min(end, now() + 30000),
    };
  }
  const discord = createDiscordReminders({ db: store.db, freshWar, now, discordFetch });
  async function tick() {
    if (running) return;
    running = true;
    try {
      const clans = await listClans();
      await discord.tick(clans).catch(() => console.warn('No se pudieron revisar los avisos de Discord.'));
      for (const tag of clans) await checkClan(tag, { background: true }).catch(() => {});
    } finally {
      running = false;
    }
  }
  function start() {
    if (timer) return;
    starting = setTimeout(
      () => void tick().catch(() => console.warn('No se pudieron revisar los recordatorios.')),
      0,
    );
    starting.unref();
    timer = setInterval(
      () => void tick().catch(() => console.warn('No se pudieron revisar los recordatorios.')),
      intervalMs,
    );
    timer.unref();
  }
  function stop() {
    clearInterval(timer);
    clearTimeout(starting);
    timer = null;
  }
  return { checkClan, link, discord, start, stop };
}
