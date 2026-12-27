import catalog from './catalog.json' with { type: 'json' };
import { invalid, title } from './community.js';
import { insertRows } from './database/batch.js';

const day = 86400000;
const importVersion = 2;
const categories = {
  buildings: 'buildings',
  traps: 'traps',
  heroes: 'heroes',
  units: 'troops',
  troops: 'troops',
  siege_machines: 'troops',
  spells: 'spells',
};
const priorities = { 1000007: 1, 1000014: 2, 1000000: 3, 1000071: 4 };
// Lápidas de combate de ambas aldeas y hierba del hechizo de crecimiento salvaje.
// La lápida de Halloween (8000031) sí es coleccionable.
export const battleRemains = new Set([8000009, 8000022, 8000023, 8000048, 8000114]);

// Cada lista es una foto de la exportación. Ausente significa desconocida,
// mientras que [] confirma que no hay objetos en esa sección.
function readCollection(data) {
  const collection = {};
  for (const key of ['decos', 'obstacles', 'decos2', 'obstacles2']) {
    const rows = data[key];
    if (rows === undefined) continue;
    if (!Array.isArray(rows) || rows.length > 1000) invalid('Lista inválida en ' + key + '.');
    const counts = {};
    for (const row of rows) {
      const id = row?.data;
      const count = row?.cnt === undefined ? 1 : row.cnt;
      if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(count) || count < 0 || count > 10000)
        invalid('Registro inválido en ' + key + '.');
      if (count && !battleRemains.has(id)) counts[id] = (counts[id] ?? 0) + count;
    }
    collection[key] = counts;
  }
  return collection;
}

export function planVillage(data, player, now = Date.now()) {
  if (!data || typeof data.tag !== 'string' || data.tag.trim().toUpperCase() !== player)
    invalid('El tag de la exportación debe coincidir con tu jugador vinculado.');
  const at = data.timestamp * 1000;
  if (!Number.isSafeInteger(data.timestamp) || at < 1577836800000 || at > now + 300000)
    invalid('La fecha de la exportación no es válida.');
  if (!Array.isArray(data.buildings) || data.buildings.some((b) => !b || typeof b !== 'object'))
    invalid('Faltan los edificios de la aldea.');
  const level = (id) => data.buildings.find((b) => b.data === id)?.lvl ?? 0;
  const th = level(1000001),
    lab = level(1000007),
    hall = level(1000071);
  if (!Number.isInteger(th) || th < 1 || th > 30) invalid('No se encontró el nivel del ayuntamiento.');
  const timers = [],
    choices = [];
  let unknown = 0,
    unnamed = 0,
    expired = 0;
  for (const [group, type] of Object.entries(categories)) {
    const rows = data[group] ?? [];
    if (!Array.isArray(rows) || rows.length > 500) invalid('Lista inválida en ' + group + '.');
    const kind = ['troops', 'spells'].includes(type) ? 'Laboratorio' : 'Constructor';
    for (const row of rows) {
      if (
        !Number.isSafeInteger(row?.data) ||
        !Number.isSafeInteger(row.timer ?? 0) ||
        row.timer < 0 ||
        row.timer > 90 * 86400
      )
        invalid('Registro inválido en ' + group + '.');
      const { data: id, lvl, cnt = 1, timer } = row;
      const item = catalog.items[id];
      // Las exportaciones usan 1xxxxxx para edificios. No inferir mejoras de registros agrupados
      // ni asignar un constructor a un ID de otra categoría.
      const unnamedBuilding =
        !item && type === 'buildings' && id >= 1000000 && id < 2000000 && timer > 0 && cnt === 1;
      if ((!unnamedBuilding && item?.type !== type) || !Number.isInteger(cnt) || cnt < 1 || cnt > 1000) {
        unknown++;
        continue;
      }
      if (timer) {
        if (cnt !== 1 || item?.category === 'Wall') {
          unknown++;
          continue;
        }
        const due = at + timer * 1000;
        if (due > now) {
          if (unnamedBuilding) unnamed++;
          timers.push({ kind, name: item?.name ?? 'Edificio #' + id, due });
        } else expired++;
        continue;
      }
      if (!Number.isInteger(lvl) || lvl < 0 || lvl > 500) {
        unknown++;
        continue;
      }
      const next = item.levels.find(([n]) => n === lvl + 1);
      if (!next || !lvl || !next[1] || next[1] > th || next[2] > lab || next[3] > hall || id === 1000001) continue;
      const priority =
        priorities[id] ??
        (type === 'heroes'
          ? 5
          : item.category === 'Army'
            ? 6
            : kind === 'Laboratorio'
              ? 7
              : item.category === 'Defense'
                ? 8
                : 9);
      choices.push({ id, name: item.name, kind, lvl, next: next[0], count: cnt, priority });
    }
  }
  if (timers.length > 16) invalid('Demasiados temporizadores en la exportación.');
  choices.sort((a, b) => a.priority - b.priority || a.lvl - b.lvl || a.name.localeCompare(b.name, 'es'));
  return { importVersion, at, th, unknown, unnamed, expired, choices, timers, collection: readCollection(data) };
}

export function createVillage({ db, deliver, now = Date.now }) {
  const insert = 'INSERT INTO village_alerts(user,kind,name,due,source)';
  async function list(user) {
    const v = await db.one('SELECT * FROM villages WHERE user=?', user);
    return {
      plan: JSON.parse(v?.summary ?? 'null'),
      emailEnabled: !!v?.email_enabled,
      alerts: await db.all(
        'SELECT id,kind,name,due,source,status FROM village_alerts WHERE user=? ORDER BY due,id',
        user,
      ),
    };
  }
  async function configure(user, enabled) {
    if (typeof enabled !== 'boolean') invalid('Elegí si querés recibir correos.');
    await db.run(
      'INSERT INTO villages(user,email_enabled) VALUES(?,?) ON DUPLICATE KEY UPDATE email_enabled=VALUES(email_enabled)',
      user,
      +enabled,
    );
    await db.run(
      "UPDATE village_alerts SET status='silent' WHERE user=? AND status='pending' AND due<=?",
      user,
      now(),
    );
  }
  async function sync(user, data) {
    const { timers, ...plan } = planVillage(data, user.player, now());
    await db.transaction(async (db) => {
      await db.one('SELECT id FROM users WHERE id=? FOR UPDATE', user.id);
      const previous = JSON.parse(
        (await db.one('SELECT summary FROM villages WHERE user=? FOR UPDATE', user.id))?.summary ?? 'null',
      );
      // El JSON original no se guarda. Permitir reprocesar una vez una exportación
      // que el importador anterior guardó con registros sin interpretar.
      const repair = previous?.at === plan.at && !previous.importVersion && previous.unknown > 0;
      if (previous?.at === plan.at && !repair && !previous.collection && Object.keys(plan.collection).length) {
        await db.run('UPDATE villages SET summary=? WHERE user=?',
          JSON.stringify({ ...previous, collection: plan.collection }), user.id);
        return;
      }
      if (previous?.at >= plan.at && !repair)
        invalid('Ya hay una exportación igual o más reciente. Copiá una nueva desde el juego.', 409);
      await db.run(
        'INSERT INTO villages(user,summary) VALUES(?,?) ON DUPLICATE KEY UPDATE summary=VALUES(summary)',
        user.id,
        JSON.stringify(plan),
      );
      await db.run("DELETE FROM village_alerts WHERE user=? AND source='json'", user.id);
      await insertRows(db, insert, timers.map((timer) => [user.id, timer.kind, timer.name, timer.due, 'json']));
    });
  }
  async function manual(user, { kind, name, due }) {
    if (
      !['Constructor', 'Laboratorio'].includes(kind) ||
      !Number.isSafeInteger(due) ||
      due <= now() ||
      due > now() + 90 * day
    )
      invalid('Elegí una fecha futura dentro de los próximos 90 días.');
    if ((await db.one("SELECT COUNT(*) AS n FROM village_alerts WHERE user=? AND source='manual'", user)).n >= 30)
      invalid('Borrá alguna alerta manual antes de agregar otra.');
    await insertRows(db, insert, [[user, kind, title(name, 50), due, 'manual']]);
  }
  async function remove(user, id) {
    if (!(await db.run('DELETE FROM village_alerts WHERE id=? AND user=?', id, user)).affectedRows)
      invalid('Alerta no encontrada.', 404);
  }
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const at = now();
      await db.run(
        "UPDATE village_alerts SET status='silent' WHERE status='pending' AND due<=? AND (due<? OR user NOT IN (SELECT user FROM villages WHERE email_enabled=1))",
        at,
        at - day,
      );
      const ready = await db.all(
        `SELECT a.*,u.email FROM village_alerts a JOIN users u ON u.id=a.user JOIN villages v ON v.user=u.id
    WHERE u.verified=1 AND v.email_enabled=1 AND a.status='pending' AND due<=? AND retry<=? ORDER BY due LIMIT 50`,
        at,
        at,
      );
      for (const a of ready) {
        // Reservar antes del envío para que dos procesos no manden el mismo aviso.
        const claimed = await db.run(
          `UPDATE village_alerts SET retry=?,attempts=attempts+1 WHERE id=? AND status='pending' AND retry<=?
      AND user IN (SELECT user FROM villages WHERE email_enabled=1)`,
          now() + 300000,
          a.id,
          now(),
        );
        if (!claimed.affectedRows) continue;
        const subject = a.kind + ' disponible · Dark of Clans';
        const message =
          'Según tu temporizador, ya terminó la mejora de ' +
          a.name +
          '. Revisá tu aldea para iniciar la siguiente.';
        try {
          const result = await deliver({
            to: a.email,
            subject,
            text: message,
            html:
              '<p>' + message.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</p>',
            idempotencyKey: 'village-' + a.user + '-' + a.id + '-' + a.due,
          });
          await db.run(
            'UPDATE village_alerts SET status=? WHERE id=?',
            result?.delivery === 'outbox' ? 'outbox' : 'sent',
            a.id,
          );
        } catch {
          await db.run(
            "UPDATE village_alerts SET status=CASE WHEN attempts>=3 THEN 'failed' ELSE 'pending' END WHERE id=?",
            a.id,
          );
        }
      }
    } finally {
      running = false;
    }
  }
  return { sync, configure, manual, remove, list, tick };
}
