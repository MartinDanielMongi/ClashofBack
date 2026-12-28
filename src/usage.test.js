import { TOTP } from 'otpauth';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createAuth } from './auth.js';
import { createUsage } from './usage.js';
import { testDatabase } from './database/testing.js';

test('usage counts openings separately, deduplicates accounts and clans, and measures return intervals', async t => {
  const db = await testDatabase();
  t.after(() => db.close());
  const create = async email => (await db.run('INSERT INTO users(email,password) VALUES(?,?)', email, 'test')).insertId;
  const a = await create('one@example.org'), b = await create('two@example.org');
  let day = 0;
  const usage = createUsage(db, () => Date.UTC(2026, 0, 1 + day));
  const record = (country, accountId, clanTag) =>
    usage.record({ get: () => country }, { opening: true, accountId, clanTag });
  assert.equal((await usage.report(7)).averageGap, null);
  await record('AR', a, '#ABC');
  day = 86;
  await record('ar', a, '#XYZ');
  await record('AR', a, '#XYZ');
  await record('MX', b, '#XYZ');
  day = 88;
  await record('US', a, '#XYZ');
  day = 90;
  await record(undefined, a, '#XYZ');
  await record('invalid');
  const summary = await usage.report(7);
  assert.equal(summary.registered, 2);
  assert.equal(summary.linked, 0);
  await db.run('UPDATE users SET player=? WHERE id=?', '#PPP', a);
  assert.equal((await usage.report(7)).linked, 0);
  await db.run('UPDATE users SET verified=1 WHERE id=?', a);
  assert.equal((await usage.report(90)).linked, 1);
  assert.equal(summary.accounts, 2);
  assert.equal(summary.opens, 6);
  assert.equal(summary.clans, 1);
  assert.equal(summary.returning, 1);
  assert.deepEqual(summary.frequency, [1,1,0,0]);
  assert.equal(summary.averageDays, 2);
  assert.equal(summary.averageGap, 2);
  assert.equal(summary.daily.length, 7);
  assert.deepEqual(summary.daily[2], { date: '2026-03-28', accounts: 2, clans: 1, opens: 3 });
  assert.equal(summary.countries.find(row => row.country === 'US').accounts, 1);
  assert.equal(summary.countries.find(row => row.country === 'ZZ').opens, 2);
  assert.equal((await db.one('SELECT COUNT(*) AS n FROM usage_clans WHERE clan_tag=?','#ABC')).n, 0);
  assert.equal((await usage.report(90)).opens, 6);
  const excludingA = await usage.report(7, a);
  assert.equal(excludingA.accounts, 1);
  assert.equal(excludingA.returning, 0);
  assert.deepEqual(excludingA.frequency, [1, 0, 0, 0]);
  assert.equal(excludingA.daily[2].accounts, 1);
  assert.equal(excludingA.daily[4].accounts, 0);
  assert.equal(excludingA.countries.find(row => row.country === 'US').accounts, 0);
  assert.equal(excludingA.countries.find(row => row.country === 'MX').accounts, 1);
  assert.equal(excludingA.opens, 6);
  assert.equal(excludingA.clans, 1);
  day += 7;
  assert.equal((await usage.report(7)).accounts, 0);
  assert.equal((await usage.report(30)).accounts, 2);
});

test('site usage requires the configured verified owner, even for clan leaders', async t => {
  const db = await testDatabase();
  const origin = 'http://127.0.0.1:5173';
  const adminEmail = 'owner@example.org';
  const app = express();
  const oldToken = process.env.COC_API_TOKEN;
  process.env.COC_API_TOKEN = 'test';
  t.after(() => {
    if (oldToken === undefined) delete process.env.COC_API_TOKEN;
    else process.env.COC_API_TOKEN = oldToken;
  });
  let verificationToken, enrollmentCode;
  let manualRuns = 0;
  const options = {
    db, origin,
    collectionSync: {
      start: async manual => { assert.equal(manual, true); manualRuns++; return {}; },
      status: async () => ({ state: 'ok' }),
      list: async () => [],
    },
    sendMail: async (_, url) => { verificationToken = url.split('#verifyEmail=')[1]; },
    sendAdminCode: async (_, code) => { enrollmentCode = code; },
    apiFetch: async url => {
      const memberList = [{ tag: '#PPP', role: 'member' }, { tag: '#YYY', role: 'leader' }];
      const player = memberList.find(m => url.endsWith(encodeURIComponent(m.tag)));
      return Response.json(player
        ? { ...player, clan: { tag: '#QQQ' } }
        : { tag: '#QQQ', name: 'Clan test', memberList });
    },
  };
  app.use('/auth', createAuth({ ...options, adminEmail }).router);
  app.use('/disabled', createAuth({ ...options, adminEmail: '' }).router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await db.close();
  });
  const cookies = new Map();
  const call = async (path, body) => {
    const cookie = [...cookies.values()].join('; ');
    const res = await fetch('http://127.0.0.1:' + server.address().port + path, {
      method: body ? 'POST' : 'GET',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json', 'x-vercel-ip-country': 'AR' },
      body: JSON.stringify(body),
    });
    for (const header of res.headers.getSetCookie()) {
      const pair = header.split(';')[0];
      cookies.set(pair.split('=')[0], pair);
    }
    return { status: res.status, cache: res.headers.get('cache-control'), data: await res.json() };
  };
  const register = email => call('/auth/register', { email, password: 'password only for test', isSiteAdmin: true });
  assert.equal((await call('/auth/admin/collection')).status, 401);
  assert.equal((await call('/auth/admin/collection', {})).status, 401);
  assert.equal((await call('/auth/village/catalog')).status, 401);
  assert.equal((await call('/auth/admin/usage')).status, 401);
  await call('/auth/me');
  assert.equal((await register(adminEmail)).data.user.isSiteAdmin, false);
  assert.equal((await call('/auth/admin/collection', {})).status, 403);
  assert.equal((await call('/auth/admin/usage')).status, 403);
  assert.equal(cookies.has('cc_skip_opens'), false);
  await call('/auth/verify-email', { token: verificationToken });
  assert.equal(cookies.get('cc_skip_opens'), 'cc_skip_opens=1');
  const credentials = { email: adminEmail, password: 'password only for test' };
  const first = (await call('/auth/login', credentials)).data.mfa;
  assert.equal(first.step, 'email');
  assert.equal((await call('/auth/admin/usage')).status, 401);
  const { setup } = (await call('/auth/mfa', { challenge: first.challenge, code: enrollmentCode })).data;
  const authenticator = new TOTP({ secret: setup.secret });
  const proof = { challenge: first.challenge, code: authenticator.generate() };
  assert.equal((await call('/auth/mfa', proof)).status, 200);
  assert.equal((await call('/auth/mfa', proof)).status, 410);
  assert.equal((await call('/auth/admin/security')).data.codes, 8);
  cookies.delete('cc_skip_opens');
  await db.run('UPDATE users SET player=? WHERE email=?', '#PPP', adminEmail);
  assert.equal((await call('/auth/me')).data.user.isSiteAdmin, true);
  assert.equal((await call('/auth/admin/collection')).data.state, 'ok');
  assert.equal((await call('/auth/admin/collection', {})).status, 202);
  assert.equal((await call('/disabled/admin/collection', {})).status, 403);
  assert.equal(cookies.has('cc_skip_opens'), true);
  assert.equal((await call('/auth/dashboard')).data.data.tag, '#QQQ');
  assert.equal((await db.one('SELECT COUNT(*) AS n FROM usage_accounts')).n, 0);
  // Simula una visita de la cuenta administradora anterior a la exclusión.
  await db.run('INSERT INTO usage_accounts SELECT ?, id, ? FROM users WHERE email=?',
    Math.floor(Date.now() / 86400000), 'US', adminEmail);
  const report = await call('/auth/admin/usage?days=7');
  assert.equal(report.cache, 'no-store');
  assert.equal(report.status, 200);
  assert.equal(report.data.accounts, 0);
  assert.equal(report.data.linked, 1);
  assert.equal(report.data.opens, 1);
  assert.equal(report.data.clans, 0);
  assert.deepEqual(report.data.countries, [{ country: 'AR', opens: 1, accounts: 0 }]);
  assert.equal(report.data.daily.length, 7);
  assert.equal(JSON.stringify(report.data).includes(adminEmail), false);
  assert.equal((await call('/disabled/admin/usage')).status, 403);
  assert.equal((await call('/auth/admin/usage?days=365')).status, 400);
  await call('/auth/logout', {});
  assert.equal((await call('/auth/admin/usage')).status, 401);
  await call('/auth/me');
  await call('/auth/me');
  assert.equal((await db.one('SELECT opens FROM usage_opens')).opens, 1);
  await register('leader@example.org');
  await db.run('UPDATE users SET verified=1, player=? WHERE email=?', '#YYY', 'leader@example.org');
  assert.equal((await call('/auth/me')).data.user.isSiteAdmin, false);
  assert.equal((await call('/auth/dashboard')).data.isLeader, true);
  assert.equal((await call('/auth/admin/usage?isSiteAdmin=true')).status, 403);
  assert.equal((await call('/auth/admin/security')).status, 403);
  assert.equal((await call('/auth/admin/security/revoke', {})).status, 403);
  assert.equal((await call('/auth/admin/collection')).status, 403);
  assert.equal((await call('/auth/admin/collection', {})).status, 403);
  assert.equal(manualRuns, 1);
  assert.deepEqual((await call('/auth/village/catalog')).data.items, []);
  await call('/auth/logout', {});
  cookies.clear();
  const second = (await call('/auth/login', credentials)).data.mfa;
  assert.equal(second.step, 'verify');
  const challenge = second.challenge;
  assert.equal((await call('/auth/mfa', { challenge, code: proof.code })).status, 401);
  const replacement = (await call('/auth/mfa', { challenge, code: setup.codes[0] })).data.setup;
  assert.notEqual(replacement.secret, setup.secret);
  const code = new TOTP({ secret: replacement.secret }).generate();
  assert.equal((await call('/auth/mfa', { challenge, code })).status, 200);
  assert.equal(cookies.has('cc_skip_opens'), true);
  const after = (await call('/auth/admin/usage')).data;
  assert.equal(after.accounts, 1);
  assert.equal(after.opens, 2);
  assert.equal(after.clans, 1);
  assert.equal(after.registered, 2);
  assert.equal(after.linked, 2);
  const original = cookies.get('cc_session');
  cookies.clear();
  const login = (await call('/auth/login', credentials)).data.mfa;
  assert.equal(login.step, 'verify');
  assert.equal((await call('/auth/admin/security')).status, 401);
  const nextCode = new TOTP({ secret: replacement.secret }).generate({ timestamp: Date.now() + 30000 });
  assert.equal((await call('/auth/mfa', { challenge: login.challenge, code: nextCode })).status, 200);
  const panel = (await call('/auth/admin/security')).data;
  assert.equal(panel.sessions, 2);
  assert.ok(panel.alerts > 0);
  assert.equal(JSON.stringify(panel).includes(replacement.secret), false);
  assert.equal((await call('/auth/admin/security/revoke', {})).status, 200);
  assert.equal((await call('/auth/admin/security')).data.sessions, 1);
  cookies.set('cc_session', original);
  assert.equal((await call('/auth/admin/security')).status, 401);
  assert.equal((await db.one('SELECT country FROM usage_accounts WHERE account_id=(SELECT id FROM users WHERE email=?)', adminEmail)).country, 'US');
});
