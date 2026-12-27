import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { createClanSearch } from './clan-search.js';

async function setup(t, apiFetch, token = 'test-key') {
  const app = express();
  app.get('/api/clans', createClanSearch({ apiFetch, token }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return async params => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/clans?' + new URLSearchParams(params));
    return { status: response.status, body: await response.json() };
  };
}

test('consulta nombres y cursores sin mezclar los parámetros, y devuelve solo el resumen público', async t => {
  const name = 'Elfos & Dragones + #1';
  const after = 'next+/=';
  const seen = [];
  const get = await setup(t, async (path, options) => {
    const url = new URL(path);
    seen.push([url.origin + url.pathname, Object.fromEntries(url.searchParams), options.headers.Authorization]);
    const items = ['#PPP', '#QQQ'].map(tag => ({
      name, tag, clanLevel: 20, members: 35, clanPoints: 40000, location: { name: 'Argentina' },
      badgeUrls: { small: 'badge.png' }, memberList: [{ name: 'Player' }],
    }));
    return Response.json({ items, paging: { cursors: { after } } });
  });
  const first = await get({ name: '  ' + name + '  ' });
  assert.equal(first.status, 200);
  assert.equal(first.body.mode, 'live');
  assert.equal(first.body.after, after);
  assert.equal(first.body.items.length, 2);
  assert.deepEqual(first.body.items[0], {
    name, tag: '#PPP', clanLevel: 20, members: 35, clanPoints: 40000, location: 'Argentina', badge: 'badge.png',
  });
  assert.equal((await get({ name, after })).body.after, null);
  assert.deepEqual(seen, [
    ['https://api.clashofclans.com/v1/clans', { name, limit: '50' }, 'Bearer test-key'],
    ['https://api.clashofclans.com/v1/clans', { name, limit: '50', after }, 'Bearer test-key'],
  ]);
});

test('valida antes de consultar y no confunde errores de Supercell con resultados vacíos', async t => {
  let calls = 0;
  const get = await setup(t, async () => {
    calls++;
    if (calls === 1) return Response.json({ items: [] });
    if (calls === 2) return Response.json({ reason: 'accessDenied.invalidIp', message: 'internal' }, { status: 403 });
    if (calls === 3) return Response.json({}, { status: 429 });
    throw Error('offline');
  });
  for (const params of [{}, { name: ' a ' }, { name: 'a'.repeat(51) }, { name: 'Clan', after: 'x'.repeat(1025) }])
    assert.equal((await get(params)).status, 400);
  assert.equal(calls, 0);
  assert.deepEqual((await get({ name: 'Dragones' })).body, { mode: 'live', items: [], after: null });
  const blocked = await get({ name: 'Dragones' });
  assert.equal(blocked.status, 403);
  assert.match(blocked.body.error, /IP de salida/);
  assert.equal((await get({ name: 'Dragones' })).status, 429);
  assert.equal((await get({ name: 'Dragones' })).status, 502);
});

test('la búsqueda de ejemplo distingue los nombres que no coinciden', async t => {
  const get = await setup(t, undefined, '');
  const demo = await get({ name: 'guardianes' });
  assert.equal(demo.body.mode, 'demo');
  assert.equal(demo.body.items.length, 1);
  assert.equal((await get({ name: 'Sin coincidencias' })).body.items.length, 0);
});
