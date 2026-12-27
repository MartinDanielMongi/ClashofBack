import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDatabase } from './database/testing.js';
import { createCollectionSync } from './collection-sync.js';

const hour = 3600000;
const pixel = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
const item = { kind: 'decoration', village: 'home', name: 'Ice Stag', image: 'sprites/18000252.webp?v=abcd', year: 2026 };
const tree = { kind: 'obstacle', village: 'home', name: 'Tree', image: 'sprites/8000141.webp', section: 'Clashmas Trees' };

test('completa objetos locales y descargados sin contarlos como novedades ni volver a bajar imágenes', async t => {
  const db = await testDatabase();
  t.after(() => db.close());
  let time = Date.now();
  let online = true;
  let downloads = 0;
  const get = url => {
    if (!online) return new Response(null, { status: 503 });
    if (url.endsWith('ES.json')) return Response.json({ DRAGON: 'Estatua de dragón eléctrico' });
    if (url.endsWith('decorations.json')) return Response.json({ items: [
      { _id: 18000208, name: 'Electro Dragon Statue', TID: { name: 'DRAGON' }, village: 'home' },
    ] });
    if (url.endsWith('obstacles.json')) return Response.json({ items: [
      { _id: 8000079, name: 'Glowy Lantern', TID: { name: 'LANTERN_2019' }, village: 'home' },
    ] });
    if (url.endsWith('api/items')) return Response.json([
      { ...item, name: 'Electro Dragon Statue', image: 'sprites/18000208.webp' },
      { ...tree, name: 'Glowy Lantern', section: 'Lunar New Year Obstacles', image: 'sprites/8000079.webp', year: 2020 },
      { ...tree, village: 'builder', image: 'sprites/8000041.webp', year: 2013 },
      { ...tree, year: 2025 }, item,
    ]);
    downloads++;
    return new Response(pixel);
  };
  const sync = createCollectionSync({ db, get, now: () => time });
  for (const [id, section] of [[18000252, 'decos'], [8000141, 'obstacles']]) {
    await db.run('INSERT INTO collection_items VALUES(?,?,?,?)', id,
      JSON.stringify({ ids: [id], section, en: 'Example', theme: 'event' }), pixel, time - hour);
  }
  await (await sync.start()).done;
  const entries = await sync.list({ includeBase: true });
  const byId = id => entries.find(i => i.ids[0] === id);
  assert.equal(byId(18000208).base, true);
  assert.equal(byId(18000208).year, 2026);
  assert.equal(byId(18000208).es, 'Estatua de dragón eléctrico');
  assert.equal(byId(8000079).year, 2020);
  assert.equal(byId(8000041)?.year, undefined);
  assert.equal(byId(8000141).year, 2025);
  assert.equal(byId(8000141).theme, 'christmas');
  assert.equal(byId(18000252).year, 2026);
  assert.equal((await sync.status()).added, 0);
  assert.equal((await sync.status()).recent.length, 2);
  assert.equal(downloads, 0);
  time += 24 * hour;
  online = false;
  await (await sync.start()).done;
  assert.deepEqual(await sync.list({ includeBase: true }), entries);
});
function source(url) {
  if (url.endsWith('ES.json')) return Response.json({ TEST: 'Ciervo de hielo' });
  if (url.endsWith('decorations.json')) return Response.json({ items: [
    { _id: 18000252, name: 'Ice Stag', TID: { name: 'TEST' }, village: 'home' },
    { _id: 18000241, name: 'Shield Banner', village: 'home' },
  ] });
  if (url.endsWith('obstacles.json')) return Response.json({ items: [
    { _id: 8000009, name: 'Tombstone', village: 'home' },
  ] });
  if (url.endsWith('api/items')) return Response.json([item, tree]);
  return new Response(pixel);
}

test('cada 24 h, con bloqueo compartido, actualización manual, persistencia e imágenes sin duplicar', async t => {
  const db = await testDatabase();
  t.after(() => db.close());
  let time = Date.now();
  let downloads = 0;
  const gate = Promise.withResolvers();
  const options = { db, now: () => time, get: async url => {
    await gate.promise;
    if (url.includes('.webp')) downloads++;
    return source(url);
  }};
  const sync = createCollectionSync(options);
  const replica = createCollectionSync(options);
  assert.equal((await sync.status()).state, 'idle');
  const jobs = await Promise.all([sync.start(), replica.start()]);
  assert.equal(jobs.filter(Boolean).length, 1);
  assert.equal(await replica.start(true), null);
  assert.equal((await sync.status()).state, 'running');
  gate.resolve();
  await jobs.find(Boolean).done;
  const status = await sync.status();
  assert.equal(status.state, 'ok');
  assert.equal(status.added, 2);
  assert.equal(status.nextAt, time + 24 * hour);
  assert.equal(status.lastSuccess, time);
  assert.equal(status.recent[0].es, 'Ciervo de hielo');
  assert.equal(status.recent[1].theme, 'christmas');
  assert.deepEqual((await db.one('SELECT image FROM collection_items LIMIT 1')).image, pixel);
  assert.equal((await replica.list()).length, 2);
  time += 24 * hour - 1;
  assert.equal(await replica.start(), null);
  time++;
  await (await replica.start()).done;
  assert.equal((await sync.status()).added, 0);
  assert.equal((await sync.status()).recent.length, 2);
  time++;
  await (await sync.start(true)).done;
  assert.equal((await sync.status()).lastSuccess, time);
  assert.equal(downloads, 2);
});

test('un fallo parcial o total no borra fichas ni publica imágenes inválidas, reintenta y recupera bloqueos', async t => {
  const db = await testDatabase();
  t.after(() => db.close());
  let time = Date.now();
  const sync = createCollectionSync({ db, now: () => time, get: source });
  await (await sync.start()).done;
  const before = await sync.list();
  const success = time;
  time += 24 * hour;
  const broken = createCollectionSync({ db, now: () => time, get: url => {
    if (url.endsWith('api/items')) return Response.json([
      { ...item, image: 'sprites/18000290.webp' }, { ...item, image: 'https://example.org/sprites/18000291.webp' },
    ]);
    if (url === 'https://clashtools.link/decotracker/sprites/18000290.webp') return new Response('incorrecto');
    return new Response(null, { status: 503 });
  }});
  await (await broken.start()).done;
  const partial = await sync.status();
  assert.equal(partial.state, 'partial');
  assert.ok(partial.issues.includes('images'));
  assert.equal(partial.nextAt, time + hour);
  assert.equal(partial.lastSuccess, success);
  time += hour;
  const offline = createCollectionSync({ db, now: () => time, get: async () => { throw Error('offline'); } });
  await (await offline.start()).done;
  assert.equal((await sync.status()).state, 'failed');
  assert.deepEqual(await sync.list(), before);
  await db.run("UPDATE collection_sync SET state='running',started_at=?,next_at=?", time, time + 180000);
  time += 180001;
  assert.equal((await sync.status()).state, 'interrupted');
  await (await sync.start()).done;
  assert.equal((await sync.status()).state, 'ok');
});
