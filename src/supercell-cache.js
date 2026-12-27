import { isoTime } from './history.js';
import { seasonStart } from './prizes.js';

const base = 'https://api.clashofclans.com/v1/';
const jsonResponse = (body) => new Response(body, { headers: { 'Content-Type': 'application/json' } });

function lifetime(url, data, time) {
  const path = url.pathname.slice(4);
  if (!data || typeof data !== 'object') return 0;
  if (/^players\/[^/]+$/.test(path)) return data.tag === decodeURIComponent(path.split('/')[1]) ? 300000 : 0;
  if (path === 'clans' || path.endsWith('/members')) return Array.isArray(data.items) ? 120000 : 0;
  if (/^clans\/[^/]+$/.test(path)) {
    if (data.tag !== decodeURIComponent(path.split('/')[1]) || !Array.isArray(data.memberList)) return 0;
    // No trasladar los contadores de donaciones a la temporada siguiente.
    return Math.min(120000, seasonStart(time) + 28 * 86400000 - time);
  }
  if (path.endsWith('/warlog')) return Array.isArray(data.items) ? 900000 : 0;
  if (path.endsWith('/leaguegroup'))
    return Array.isArray(data.rounds) && Array.isArray(data.clans) ? 30000 : 0;
  if (path.endsWith('/currentwar') || path.startsWith('clanwarleagues/wars/')) {
    if (data.state === 'notInWar') return 30000;
    if (!data.clan?.tag || !data.opponent?.tag || !data.state) return 0;
    const end = Date.parse(isoTime(data.endTime));
    const start = Date.parse(isoTime(data.startTime));
    if (data.state === 'preparation' && start > time) return Math.min(30000, start - time);
    if (data.state === 'inWar' && Number.isFinite(end)) {
      const left = end - time;
      return left <= 600000 ? Math.min(10000, left) : Math.min(30000, left - 600000);
    }
    return 30000;
  }
  return 0;
}

// Una instancia por proceso. Cada consumidor recibe su propio cuerpo, incluso al compartir una petición.
export function createSupercellFetch({ fetchImpl = fetch, now = Date.now, maxEntries = 500, maxBytes = 16 * 1024 * 1024 } = {}) {
  const cache = new Map(), pending = new Map();
  let credential, bytes = 0;
  function remove(key) {
    const entry = cache.get(key);
    if (entry) {
      bytes -= entry.size;
      cache.delete(key);
    }
  }
  async function load(key, options, auth) {
    const response = await fetchImpl(key, { ...options, signal: AbortSignal.timeout(10000) });
    if (!response.ok) return () => response.clone?.() ?? response;
    const data = await response.json();
    const body = JSON.stringify(data);
    const time = now();
    const ttl = lifetime(new URL(key), data, time);
    const size = Buffer.byteLength(body);
    if (auth === credential && ttl > 0 && size <= maxBytes && maxEntries > 0) {
      while (cache.size >= maxEntries || bytes + size > maxBytes) remove(cache.keys().next().value);
      cache.set(key, { body, size, expires: time + ttl });
      bytes += size;
    }
    return () => jsonResponse(body);
  }
  return async function apiFetch(key, options = {}) {
    const auth = options.headers?.Authorization;
    if (!auth || typeof key !== 'string' || !key.startsWith(base) ||
        (options.method ?? 'GET') !== 'GET' || options.cache === 'no-store')
      return fetchImpl(key, options);
    options.signal?.throwIfAborted();
    if (credential !== auth) {
      credential = auth;
      cache.clear();
      pending.clear();
      bytes = 0;
    }
    const entry = cache.get(key);
    if (entry && entry.expires > now() && options.cache !== 'reload') {
      cache.delete(key);
      cache.set(key, entry);
      return jsonResponse(entry.body);
    }
    remove(key);
    let task = pending.get(key);
    if (!task) {
      task = load(key, options, auth).finally(() => {
        if (pending.get(key) === task) pending.delete(key);
      });
      pending.set(key, task);
    }
    const result = await task;
    options.signal?.throwIfAborted();
    return result();
  };
}
