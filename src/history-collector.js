import { recoverWars } from './war-archive.js';
import { loadCwl } from './cwl.js';
import { isDeepStrictEqual } from 'node:util';
import { isoTime } from './history.js';

// El registro está ordenado del más reciente al más antiguo. Guardar la cabecera
// solo después de procesar todas las páginas necesarias, nunca tras un error.
async function syncLog(history, clanTag, read, warnings) {
  const previous = await history.recentLog(clanTag);
  const head = [];
  const visited = new Set();
  let cursor, saved = 0, remaining = 250;
  for (let page = 0; page < 6 && remaining > 0; page++) {
    const limit = !cursor && previous.length ? 10 : Math.min(50, remaining);
    const log = await read('clans/' + encodeURIComponent(clanTag) + '/warlog?limit=' + limit +
      (cursor ? '&after=' + encodeURIComponent(cursor) : ''));
    if (!Array.isArray(log.items)) throw Error('El registro de resultados está incompleto.');
    let overlap = false;
    for (const entry of log.items.slice(0, remaining)) {
      if (entry.clan?.tag !== clanTag || !isoTime(entry.endTime)) continue;
      if (head.length < 10) head.push(entry);
      const known = previous.find((item) => item.endTime === entry.endTime &&
        item.opponent?.tag === entry.opponent?.tag);
      if (known) overlap = true;
      if (known && isDeepStrictEqual(known, entry)) continue;
      if (overlap && !known && page > 0) continue;
      if (!entry.opponent?.tag || !entry.result || entry.type === 'cwl' || entry.isCwl) continue;
      const result = await history.saveSnapshot({ clanTag, kind: 'normal', war: entry, summary: true });
      if (result.saved) saved++;
    }
    cursor = log.paging?.cursors?.after;
    if (overlap || !cursor) break;
    if (visited.has(cursor)) throw Error('El registro devolvió una página repetida.');
    visited.add(cursor);
    remaining -= limit;
    if (remaining <= 0) warnings.push({
      source: 'Resultados anteriores',
      message: 'Se importaron hasta 250 resultados recientes; se alcanzó el límite de paginación.',
    });
  }
  if (head.length && !isDeepStrictEqual(head, previous)) await history.rememberLog(clanTag, head);
  return saved;
}

export function createHistoryCollector({
  history,
  apiFetch = fetch,
  archiveFetch,
  token = () => process.env.COC_API_TOKEN,
  intervalMs = 300000,
  listClans = async () => await history.tracked(),
} = {}) {
  const archiveAttempts = new Map();
  const pending = new Map(),
    attempts = new Map();
  let timer,
    starting,
    running = false;
  async function request(path, refresh = false) {
    let response;
    try {
      response = await apiFetch('https://api.clashofclans.com/v1/' + path, {
        cache: refresh ? 'reload' : 'default',
        headers: { Authorization: 'Bearer ' + token() },
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw Object.assign(new Error('No se pudo conectar con Supercell.'), { status: 502 });
    }
    if (!response.ok)
      throw Object.assign(
        new Error(
          response.status === 403
            ? 'Acceso denegado: revisá el registro público, el token y la IP.'
            : response.status === 404
              ? 'Datos no disponibles en Supercell.'
              : response.status === 429
                ? 'Supercell limitó las consultas; se reintentará más tarde.'
                : 'Supercell no pudo responder.',
        ),
        { status: response.status },
      );
    return response.json();
  }
  async function sync(clanTag, { force = false } = {}) {
    if (pending.has(clanTag)) return pending.get(clanTag);
    if (Date.now() - (attempts.get(clanTag) ?? 0) < (force ? 30000 : intervalMs)) return { skipped: true };
    if (!token()) return { skipped: true, message: 'La captura histórica requiere la API real.' };
    attempts.set(clanTag, Date.now());
    const task = (async () => {
      const warnings = [];
      const read = (path, refresh = false) => request(path, force || refresh);
      const jobs = [
        [
          'Guerra normal',
          async () => {
            const war = await read('clans/' + encodeURIComponent(clanTag) + '/currentwar');
            return (await history.saveSnapshot({ clanTag, kind: 'normal', war, mode: 'live' })).saved ? 1 : 0;
          },
        ],
        [
          'Resultados anteriores',
          async () => {
            const scanArchive = archiveFetch && (force || Date.now() - (archiveAttempts.get(clanTag) ?? 0) >= 3600000);
            let saved = await syncLog(history, clanTag, (path) => read(path, scanArchive), warnings);
            // Consultar el archivo solo para clanes con registro público confirmado en esta lectura.
            if (scanArchive) {
              archiveAttempts.set(clanTag, Date.now());
              try {
                saved += await recoverWars(history, clanTag, archiveFetch);
              } catch {
                warnings.push({
                  source: 'ClashKing',
                  message: 'No se pudo completar el detalle histórico. Se conservan los datos de Supercell.',
                });
              }
            }
            return saved;
          },
        ],
        [
          'CWL',
          async () => {
            const result = { mode: 'live', ...(await loadCwl(clanTag, read, history.finalRounds)) };
            let saved = await history.saveLeague(clanTag, result);
            if (result.incomplete) warnings.push({ source: 'CWL', message: result.message });
            const seen = new Set(result.rounds.filter((row) => row.data).map((row) => row.warTag));
            const known = (await history.pendingCwl(clanTag)).filter((warTag) => !seen.has(warTag));
            for (let i = 0; i < known.length; i += 4) {
              const responses = await Promise.allSettled(
                known.slice(i, i + 4).map(async (warTag) => {
                  const war = await read('clanwarleagues/wars/' + encodeURIComponent(warTag));
                  return (await history.saveSnapshot({ clanTag, kind: 'cwl', war, warTag, mode: 'live' })).saved
                    ? 1
                    : 0;
                }),
              );
              for (const response of responses)
                if (response.status === 'fulfilled') saved += response.value;
                else
                  warnings.push({
                    source: 'CWL pendiente',
                    message: response.reason.status ? response.reason.message : 'No se pudo guardar la ronda.',
                  });
            }
            return saved;
          },
        ],
      ];
      const results = await Promise.allSettled(jobs.map(([, job]) => job()));
      let saved = 0;
      for (let i = 0; i < results.length; i++)
        if (results[i].status === 'fulfilled') saved += results[i].value;
        else
          warnings.push({
            source: jobs[i][0],
            message: results[i].reason.status
              ? results[i].reason.message
              : 'No se pudo completar la actualización.',
          });
      await history.syncStatus(clanTag, warnings);
      return { saved, warnings, syncedAt: Date.now() };
    })();
    pending.set(clanTag, task);
    try {
      return await task;
    } finally {
      pending.delete(clanTag);
    }
  }
  async function tick() {
    if (running) return;
    running = true;
    try {
      for (const tag of await listClans()) await sync(tag).catch(() => {});
    } finally {
      running = false;
    }
  }
  function start() {
    if (timer) return;
    starting = setTimeout(() => void tick().catch(() => console.warn('No se pudo sincronizar el historial.')), 0);
    starting.unref();
    timer = setInterval(
      () => void tick().catch(() => console.warn('No se pudo sincronizar el historial.')),
      intervalMs,
    );
    timer.unref();
  }
  function stop() {
    clearInterval(timer);
    clearTimeout(starting);
    timer = null;
  }
  return { sync, start, stop, isSyncing: (tag) => pending.has(tag) };
}
