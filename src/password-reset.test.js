import { testDatabase } from './database/testing.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createAuth } from './auth.js';

async function fixture(t, { mailFails = false } = {}) {
  const emails = [],
    errors = [],
    origin = 'http://127.0.0.1:5173';
  const { router, db } = createAuth({
    db: await testDatabase(),
    origin,
    reportMailError: (e) => errors.push(e.code),
    sendMail: async (to, url, purpose) => {
      if (mailFails) throw Object.assign(new Error('private details'), { code: 'TEST_FAILURE' });
      emails.push({ to, url, purpose });
    },
  });
  const app = express();
  app.use('/api/auth', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await db.close();
  });
  const base = 'http://127.0.0.1:' + server.address().port + '/api/auth/';
  async function call(path, body, cookie = '') {
    const response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: response.status,
      body: await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  }
  const token = () => new URLSearchParams(new URL(emails.at(-1).url).hash.slice(1)).get('resetPassword');
  const register = () => call('register', { email: 'leader@example.com', password: 'original password 123' });
  return { emails, errors, db, call, token, register };
}

test('recuperación cambia contraseña, consume enlace y revoca todas las sesiones', async (t) => {
  const f = await fixture(t);
  const registration = await f.register();
  const login = await f.call('login', { email: 'leader@example.com', password: 'original password 123' });
  const answer = await f.call('forgot-password', { email: ' LEADER@example.com ' });
  assert.equal(answer.status, 200);
  assert.equal(f.emails.at(-1).purpose, 'reset');
  const token = f.token();
  assert.equal(token.length, 64);
  assert.equal(f.emails.at(-1).url.includes('?'), false);
  const stored = await f.db.one('SELECT token,expires FROM password_resets');
  assert.notEqual(stored.token, token);
  assert.ok(stored.expires > Date.now() + 19 * 60000);
  assert.equal(JSON.stringify(answer.body).includes(token), false);
  assert.equal((await f.call('reset-password', { token, password: 'short' })).status, 400);
  const changed = await f.call('reset-password', { token, password: 'new password 12345' });
  assert.equal(changed.status, 200);
  for (const cookie of [registration.cookie, login.cookie])
    assert.equal((await f.call('me', undefined, cookie)).body.user, null);
  assert.equal((await f.call('reset-password', { token, password: 'third password 12345' })).status, 400);
  assert.equal(
    (await f.call('login', { email: 'leader@example.com', password: 'original password 123' })).status,
    401,
  );
  assert.equal(
    (await f.call('login', { email: 'leader@example.com', password: 'new password 12345' })).status,
    200,
  );
  assert.equal((await f.db.one('SELECT COUNT(*) AS n FROM confirmations')).n, 0);
});

test('enlaces vencidos, reemplazados e inválidos no cambian la contraseña', async (t) => {
  const f = await fixture(t);
  await f.register();
  await f.call('forgot-password', { email: 'leader@example.com' });
  const old = f.token();
  await f.db.run('UPDATE mail_limits SET sent=0');
  await f.call('forgot-password', { email: 'leader@example.com' });
  const current = f.token();
  assert.notEqual(old, current);
  assert.equal((await f.call('reset-password', { token: old, password: 'new password 12345' })).status, 400);
  await f.db.run('UPDATE password_resets SET expires=0');
  assert.equal((await f.call('reset-password', { token: current, password: 'new password 12345' })).status, 400);
  assert.equal((await f.call('reset-password', { token: 'invalid', password: 'new password 12345' })).status, 400);
  assert.equal(
    (await f.call('login', { email: 'leader@example.com', password: 'original password 123' })).status,
    200,
  );
});

test('el mismo enlace no se puede consumir en dos solicitudes concurrentes', async (t) => {
  const f = await fixture(t);
  await f.register();
  await f.call('forgot-password', { email: 'leader@example.com' });
  const token = f.token();
  const results = await Promise.all([
    f.call('reset-password', { token, password: 'first password 12345' }),
    f.call('reset-password', { token, password: 'second password 12345' }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
});

test('respuesta genérica y cooldown por email evitan revelar usuarios y enviar duplicados', async (t) => {
  const f = await fixture(t);
  await f.register();
  const known = await f.call('forgot-password', { email: 'leader@example.com' }),
    unknown = await f.call('forgot-password', { email: 'unknown@example.com' });
  assert.deepEqual(known, unknown);
  const sent = f.emails.length;
  await f.call('forgot-password', { email: 'leader@example.com' });
  assert.equal(f.emails.length, sent);
  assert.equal((await f.call('forgot-password', { email: 'not an email' })).status, 400);
});

test('si el correo falla se conserva la cuenta y se invalidan los enlaces no enviados', async (t) => {
  const f = await fixture(t, { mailFails: true });
  const registration = await f.register();
  assert.equal(registration.status, 201);
  assert.equal(registration.body.emailSent, false);
  assert.equal((await f.db.one('SELECT COUNT(*) AS n FROM confirmations')).n, 0);
  const answer = await f.call('forgot-password', { email: 'leader@example.com' }),
    unknown = await f.call('forgot-password', { email: 'unknown@example.com' });
  assert.deepEqual(answer, unknown);
  assert.equal((await f.db.one('SELECT COUNT(*) AS n FROM password_resets')).n, 0);
  assert.deepEqual(f.errors, ['TEST_FAILURE', 'TEST_FAILURE']);
  assert.equal(JSON.stringify(answer).includes('private details'), false);
});

test('reenviar verificación aplica cooldown e invalida el enlace anterior', async (t) => {
  const f = await fixture(t);
  const registration = await f.register();
  const old = new URLSearchParams(new URL(f.emails[0].url).hash.slice(1)).get('verifyEmail');
  assert.equal((await f.call('resend-email', {}, registration.cookie)).status, 429);
  await f.db.run('UPDATE mail_limits SET sent=0');
  assert.equal((await f.call('resend-email', {}, registration.cookie)).status, 200);
  assert.equal((await f.call('verify-email', { token: old }, registration.cookie)).status, 400);
  const next = new URLSearchParams(new URL(f.emails.at(-1).url).hash.slice(1)).get('verifyEmail');
  assert.equal((await f.call('verify-email', { token: next }, registration.cookie)).status, 200);
});
