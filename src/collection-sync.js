import { discover } from './collection-sources.js';

const hour = 3600000;
const lease = 3 * 60000;
const readState = 'SELECT * FROM collection_sync WHERE id=1';

export function createCollectionSync({ db, get = fetch, now = Date.now }) {
  async function list({ includeBase = false } = {}) {
    const rows = await db.all('SELECT details FROM collection_items ORDER BY item_id');
    const items = rows.map(row => JSON.parse(row.details));
    if (!includeBase) return items;
    const metadata = await db.one('SELECT details FROM collection_base_metadata WHERE id=1');
    return items.concat(JSON.parse(metadata?.details ?? '[]'));
  }

  async function status() {
    const row = await db.one(readState);
    const recent = await db.all(
      'SELECT details, added_at FROM collection_items ORDER BY added_at DESC, item_id DESC LIMIT 20',
    );
    const interrupted = row?.state === 'running' && row.started_at + lease <= now();
    return {
      state: interrupted ? 'interrupted' : row?.state ?? 'idle',
      lastAttempt: row?.started_at ?? null, lastSuccess: row?.success_at ?? null,
      nextAt: row?.state === 'running' ? null : row?.next_at ?? null,
      added: row?.added ?? 0, issues: JSON.parse(row?.issues ?? '[]'),
      recent: recent.map(r => ({ ...JSON.parse(r.details), addedAt: r.added_at })),
    };
  }

  async function run(started) {
    let result;
    const supplements = new Map();
    try {
      const existing = new Map((await list({ includeBase: true })).map(item => [item.ids[0], item]));
      for (const [id, item] of existing) if (item.base) supplements.set(id, item);
      result = await discover(existing, get);
    } catch {
      result = { changes: [], issues: ['internal'], available: 0 };
    }
    const { changes, issues, available } = result;
    const state = !available ? 'failed' : issues.length ? 'partial' : 'ok';
    await db.transaction(async tx => {
      // Ninguna descarga se hace dentro de la transacción. Si otro proceso
      // recuperó una tarea vencida, solo ese proceso puede publicar resultados.
      const row = await tx.one(readState + ' FOR UPDATE');
      if (row.state !== 'running' || row.started_at !== started) return;
      const finished = now();
      let added = 0;
      let updatedBase = false;
      for (const { details, bytes } of changes) {
        if (details.base) {
          supplements.set(details.ids[0], details);
          updatedBase = true;
        } else if (bytes) {
          await tx.run('INSERT INTO collection_items(item_id,details,image,added_at) VALUES(?,?,?,?)',
            details.ids[0], JSON.stringify(details), bytes, finished);
          added++;
        } else {
          await tx.run('UPDATE collection_items SET details=? WHERE item_id=?', JSON.stringify(details), details.ids[0]);
        }
      }
      if (updatedBase) {
        await tx.run(
          'INSERT INTO collection_base_metadata(id,details) VALUES(1,?) ON DUPLICATE KEY UPDATE details=VALUES(details)',
          JSON.stringify([...supplements.values()]),
        );
      }
      await tx.run(
        'UPDATE collection_sync SET state=?,finished_at=?,success_at=?,next_at=?,added=?,issues=? WHERE id=1',
        state, finished, state === 'ok' ? finished : row.success_at,
        finished + (state === 'ok' ? 24 : 1) * hour, added, JSON.stringify(issues),
      );
    });
  }

  // La hora y el bloqueo persisten entre reinicios y réplicas de Railway.
  async function start(manual = false) {
    const started = now();
    const current = await db.one(readState);
    if (!current) await db.run('INSERT IGNORE INTO collection_sync(id) VALUES(1)');
    else if (!manual && current.next_at > started) return null;
    const lock = await db.run(
      `UPDATE collection_sync SET state='running',started_at=?,next_at=?,added=0,issues=NULL
       WHERE id=1 AND (state<>'running' OR started_at<=?) AND (?=1 OR next_at<=?)`,
      started, started + lease, started - lease, +manual, started,
    );
    if (!lock.affectedRows) return null;
    const done = run(started).catch(async () => {
      await db.run(
        `UPDATE collection_sync SET state='failed',finished_at=?,next_at=?,issues=?
         WHERE id=1 AND state='running' AND started_at=?`,
        now(), now() + hour, JSON.stringify(['internal']), started,
      );
    });
    // El POST solo espera la reserva. El panel consulta el estado hasta que termine.
    done.catch(() => console.warn('No se pudo registrar la actualización del catálogo.'));
    return { done };
  }

  async function serveImage(req, res) {
    if (!/^(18|8)\d{6}$/.test(req.params.id)) return res.sendStatus(404);
    const row = await db.one('SELECT image FROM collection_items WHERE item_id=?', Number(req.params.id));
    if (!row) return res.sendStatus(404);
    res.set({ 'Content-Type': 'image/webp', 'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'public, max-age=86400' }).send(row.image);
  }
  return { start, status, list, serveImage };
}
