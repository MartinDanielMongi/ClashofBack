import test from 'node:test';
import assert from 'node:assert/strict';
import { createSupercellFetch } from './supercell-cache.js';

const api = 'https://api.clashofclans.com/v1/';
const options = { headers: { Authorization: 'Bearer test' } };
const player = api + 'players/%23PPP';
const clan = api + 'clans/%23PPP';
const current = clan + '/currentwar';

test('comparte la consulta, aísla los cuerpos y solo refresca al vencer o solicitarlo', async () => {
  let calls = 0, now = 0;
  const read = createSupercellFetch({ now: () => now, fetchImpl: async () =>
    Response.json({ tag: '#PPP', memberList: [], version: ++calls }) });
  const get = async (url, opts = {}) => (await read(url, { ...options, ...opts })).json();
  const results = await Promise.all(Array.from({ length: 20 }, () => get(player)));
  results[0].memberList.push(1);
  assert.deepEqual(results[1].memberList, []);
  assert.deepEqual((await get(player)).memberList, []);
  assert.equal(calls, 1);
  await get(clan);
  now += 120000;
  assert.equal((await get(clan)).version, 3);
  assert.equal((await get(player)).version, 1);
  now += 180000;
  assert.equal((await get(player)).version, 4);
  assert.equal((await get(player, { cache: 'reload' })).version, 5);
  assert.equal((await get(player)).version, 5);
  assert.equal((await get(player, { headers: { Authorization: 'Bearer changed' } })).version, 6);
  assert.equal((await get(player)).version, 7);
});

test('no guarda verificaciones, errores ni respuestas inválidas y permite reintentar', async () => {
  let calls = 0;
  const read = createSupercellFetch({ fetchImpl: async () => {
    calls++;
    if (calls === 1) throw Error('red');
    if (calls === 2) return Response.json({ reason: 'invalid' }, { status: 403 });
    if (calls === 3) return Response.json({}, { status: 429 });
    if (calls === 4) return new Response('no json');
    if (calls === 5) return Response.json({ tag: '#OTHER' });
    return Response.json({ tag: '#PPP' });
  } });
  await assert.rejects(read(player, options), /red/);
  const errors = await Promise.all([read(player, options), read(player, options)]);
  for (const response of errors) {
    assert.equal(response.status, 403);
    assert.equal((await response.json()).reason, 'invalid');
  }
  assert.equal((await read(player, options)).status, 429);
  await assert.rejects(read(player, options), SyntaxError);
  await read(player, options);
  await read(player, options);
  await read(player, options);
  assert.equal(calls, 6);
  await Promise.all([1, 2].map(() => read(player + '/verifytoken', { ...options, method: 'POST' })));
  await read(player, { ...options, cache: 'no-store' });
  assert.equal(calls, 9);
});

test('guerra activa pasa de 30 a 10 segundos sin superar el fin de la batalla', async () => {
  let calls = 0, now = Date.UTC(2026, 0, 1, 11, 49, 15);
  const read = createSupercellFetch({ now: () => now, fetchImpl: async () =>
    Response.json({ state: 'inWar', clan: { tag: '#PPP' }, opponent: { tag: '#QQQ' },
      endTime: '20260101T120000.000Z', version: ++calls }) });
  async function after(seconds) {
    now += seconds * 1000;
    return (await (await read(current, options)).json()).version;
  }
  assert.equal(await after(0), 1);
  assert.equal(await after(29), 1);
  assert.equal(await after(1), 2);
  assert.equal(await after(15), 3);
  assert.equal(await after(9), 3);
  assert.equal(await after(1), 4);
  assert.equal(await after(589), 5);
  assert.equal(await after(1), 6);
});

test('distingue los cursores, respeta el límite de memoria y descarta lo menos usado', async () => {
  let calls = 0;
  const read = createSupercellFetch({ maxEntries: 2, maxBytes: 100, fetchImpl: async (url) =>
    Response.json({ items: [url.endsWith('big') ? 'x'.repeat(100) : ++calls] }) });
  const get = async (cursor) => (await (await read(clan + '/warlog?after=' + cursor, options)).json()).items[0];
  for (const [cursor, expected] of [['a', 1], ['b', 2], ['a', 1], ['c', 3], ['b', 4]])
    assert.equal(await get(cursor), expected);
  await get('big');
  assert.equal(await get('c'), 3);
});
