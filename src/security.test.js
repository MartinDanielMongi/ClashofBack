import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import express from 'express';
import { once } from 'node:events';
import { testDatabase } from './database/testing.js';
import { createAuth } from './auth.js';
import { createSecurity, secureHttp } from './security.js';
import { createVault, loadVault, protectStoredData, phoneContext, discordContext } from './vault.js';

const key = () => randomBytes(32).toString('base64');
const local = async (t, app) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
};

test('migración verificada e idempotente, conserva contactos y ajustes y exige la misma clave', async t => {
  const db = await testDatabase();
  t.after(() => db.close());
  const value = key(), vault = createVault(value);
  const phone = '5491100000000', hook = 'https://discord.com/api/webhooks/' + '1'.repeat(18) + '/' + 'a'.repeat(100);
  await db.run("INSERT INTO reminder_contacts VALUES('#PPP','#QQQ',?,1234)", phone);
  await db.run("INSERT INTO discord_channels VALUES('#PPP',?,'123456789012345678',1)", hook);
  await protectStoredData(db, vault);
  const before = await db.one('SELECT * FROM protected_contacts');
  const channel = await db.one('SELECT * FROM protected_channels');
  assert.equal(before.updated_at, 1234);
  assert.equal(channel.automatic, 1);
  assert.equal(channel.channel_id, '123456789012345678');
  assert.ok(!before.phone.includes(phone) && !channel.webhook.includes(hook));
  assert.equal(vault.open(phoneContext('#PPP', '#QQQ'), before.phone), phone);
  assert.equal(vault.open(discordContext('#PPP'), channel.webhook), hook);
  assert.throws(() => vault.open(phoneContext('#PPP', '#LLL'), before.phone));
  assert.equal(await db.one('SELECT 1 FROM reminder_contacts'), undefined);
  assert.equal(await db.one('SELECT 1 FROM discord_channels'), undefined);
  await protectStoredData(db, createVault(value));
  await assert.rejects(protectStoredData(db, createVault(key())), /clave original/);
  assert.deepEqual(await db.one('SELECT * FROM protected_contacts'), before);
  await assert.rejects(loadVault('mysql://localhost/local', { NODE_ENV: 'production' }), /DATA_ENCRYPTION_KEY/);
  await assert.rejects(loadVault('mysql://example.org/remote', {}), /DATA_ENCRYPTION_KEY/);
});

test('un conflicto en Discord revierte también la migración de los teléfonos', async t => {
  const db = await testDatabase();
  t.after(() => db.close());
  await db.run("INSERT INTO reminder_contacts VALUES('#PPP','#QQQ','1234567890',1234)");
  await db.run("INSERT INTO discord_channels VALUES('#PPP','original','123',1)");
  await db.run("INSERT INTO protected_channels VALUES('#PPP','existente','123',1)");
  await assert.rejects(protectStoredData(db, db.vault), { code: 'ER_DUP_ENTRY' });
  assert.equal((await db.one('SELECT phone FROM reminder_contacts')).phone, '1234567890');
  assert.equal(await db.one('SELECT 1 FROM protected_contacts'), undefined);
  assert.equal((await db.one('SELECT webhook FROM discord_channels')).webhook, 'original');
  assert.equal((await db.one('SELECT webhook FROM protected_channels')).webhook, 'existente');
});

test('la contraseña anterior solo se actualiza al validarla y sigue funcionando', async t => {
  const db = await testDatabase();
  t.after(() => db.close());
  const email = 'regular@example.org', password = 'un ejemplo de prueba', salt = randomBytes(16).toString('hex');
  const previous = salt + ':' + scryptSync(password, salt, 64).toString('hex');
  await db.run('INSERT INTO users(email,password,verified) VALUES(?,?,1)', email, previous);
  const app = express(), origin = 'http://localhost:5173';
  app.use(createAuth({ db, origin, adminEmail: '' }).router);
  const base = await local(t, app);
  const login = password => fetch(base + '/login', { method: 'POST',
    headers: { origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal((await login('incorrecta')).status, 401);
  assert.equal((await db.one('SELECT password FROM users')).password, previous);
  assert.equal((await login(password)).status, 200);
  const updated = (await db.one('SELECT password FROM users')).password;
  assert.match(updated, /^v2:/);
  assert.equal((await login(password)).status, 200);
  assert.equal((await db.one('SELECT password FROM users')).password, updated);
});

test('Helmet y los límites públicos separan imágenes, salud y consultas de la API', async t => {
  const app = express();
  const events = [];
  secureHttp(app, { record: event => events.push(event) }, { general: 2, images: 1, health: 1 });
  app.use((req, res) => res.json({ ok: true }));
  const base = await local(t, app);
  const first = await fetch(base + '/api/clans/example');
  assert.equal(first.headers.has('x-powered-by'), false);
  assert.match(first.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(first.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(base + '/api/players/example')).status, 200);
  assert.equal((await fetch(base + '/api/clans/example/currentwar')).status, 429);
  for (const path of ['/api/health', '/api/collection/images/1.webp']) {
    assert.equal((await fetch(base + path)).status, 200);
    assert.equal((await fetch(base + path)).status, 429);
  }
  assert.ok(events.includes('rate_limit'));
});

test('alertas agrupadas, sin identificadores y con caducidad', async t => {
  const db = await testDatabase();
  t.after(() => db.close());
  let now = 1800000000000;
  const security = createSecurity(db, () => now);
  await db.run("INSERT INTO users(id,email,password) VALUES(1,'test@example.org','test')");
  await db.run("INSERT INTO admin_mfa VALUES(1,'test',0,'[]')");
  for (let n = 0; n < 5; n++) await security.record('login_failed');
  await security.record('rate_limit');
  await security.record('rate_limit');
  const report = await security.report(1);
  assert.equal(report.alerts, 2);
  assert.equal(report.events.length, 2);
  assert.equal(report.events.find(e => e.type === 'rate_limit').total, 1);
  assert.ok(!JSON.stringify(report).includes('example.org'));
  now += 31 * 86400000;
  await security.record('admin_login');
  assert.equal((await db.one('SELECT COUNT(*) n FROM security_events')).n, 1);
});
