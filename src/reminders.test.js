import { testDatabase } from './database/testing.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import express from 'express';
import { createHistoryStore } from './history.js';
import { createReminderStore, createReminderEngine, normalizeWhatsAppPhone, reminderText } from './reminders.js';
import { createAuth } from './auth.js';
import { createSupercellFetch } from './supercell-cache.js';

const clanTag = '#PPP';
const webhook = 'https://discord.com/api/webhooks/123456789012345678/' + 'x'.repeat(68);
const discordId = '987654321098765432';
async function fixture(t, { remaining = 7200000, kind = 'normal', away = false, token = 'test-only' } = {}) {
  const clock = { value: Date.UTC(2026, 11, 20, 12) };
  const war = {
    state: 'inWar',
    teamSize: 2,
    endTime: new Date(clock.value + remaining).toISOString(),
    attacksPerMember: 2,
    clan: {
      tag: clanTag,
      name: 'Mi clan',
      stars: 2,
      destructionPercentage: 40,
      attacks: 1,
      members: [
        { tag: '#PYP', name: 'Sin atacar', mapPosition: 1 },
        {
          tag: '#PYY',
          name: 'Ya atacó',
          mapPosition: 2,
          attacks: [{ order: 1, attackerTag: '#PYY', defenderTag: '#QQY', stars: 2, destructionPercentage: 80 }],
        },
      ],
    },
    opponent: {
      tag: '#QQQ',
      name: 'Rival',
      stars: 0,
      destructionPercentage: 0,
      members: [{ tag: '#QQY', name: 'Objetivo', mapPosition: 1 }],
    },
  };
  const history = createHistoryStore({ db: await testDatabase() });
  t.after(async () => await history.close());
  await history.track(clanTag);
  await history.saveSnapshot({
    clanTag,
    kind,
    war,
    warTag: kind === 'cwl' ? '#CWLP' : null,
    round: kind === 'cwl' ? 3 : null,
  });
  const now = () => clock.value,
    store = createReminderStore({ history, now });
  await store.saveContact(clanTag, '#PYP', '11 1234 5678');
  await store.saveContact(clanTag, '#PYY', '11 8765 4321');
  let fail = false,
    requests = 0;
  const posts = [];
  let discordError = false;
  const engine = createReminderEngine({
    history,
    store,
    now,
    token: () => token,
    discordFetch: async (url, options) => {
      assert.equal(options.redirect, 'error');
      if (options.method === 'POST') {
        assert.ok(url.endsWith('?wait=true'));
        posts.push(JSON.parse(options.body));
        if (discordError) throw Error(url);
        return { ok: true, json: async () => ({ id: '123456789012345679' }) };
      }
      return { ok: true, json: async () => ({
        type: 1, channel_id: '123456789012345670', guild_id: '123456789012345671',
      }) };
    },
    apiFetch: createSupercellFetch({ fetchImpl: async (url, options) => {
      requests++;
      assert.equal(options.headers.Authorization, 'Bearer test-only');
      if (fail) throw Error('Offline');
      const copy = structuredClone(war);
      if (away) [copy.clan, copy.opponent] = [copy.opponent, copy.clan];
      return { ok: true, json: async () => copy };
    } }),
  });
  t.after(() => engine.stop());
  return {
    history,
    store,
    engine,
    posts,
    failDiscord: () => { discordError = true; },
    clock,
    war,
    fail: () => {
      fail = true;
    },
    requests: () => requests,
  };
}

test('Discord verifica ataques de CWL, limita menciones y evita duplicados aun con WhatsApp desactivado', async t => {
  const f = await fixture(t, { remaining: 7200001, kind: 'cwl', away: true });
  const { discord } = f.engine;
  await f.store.setEnabled(clanTag, false);
  await f.store.removeContact(clanTag, '#PYP');
  await discord.connect(clanTag, webhook);
  await discord.saveMember(clanTag, '#PYP', discordId);
  await discord.saveMember(clanTag, '#PYY', '123456789012345672');
  assert.equal((await discord.list(clanTag)).automatic, false);
  await discord.setAutomatic(clanTag, true);
  await discord.tick([clanTag]);
  assert.equal(f.posts.length, 0);
  f.clock.value++;
  f.war.opponent.name = '@everyone <@123456789012345672>';
  await Promise.all([discord.tick([clanTag]), discord.tick([clanTag])]);
  await discord.tick([clanTag]);
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.posts[0].allowed_mentions, { parse: [], users: [discordId] });
  assert.match(f.posts[0].content, /CWL · Ronda 3/);
  assert.match(f.posts[0].content, /<@987654321098765432>/);
  assert.doesNotMatch(f.posts[0].content, /@everyone|<@123456789012345672>|54911/);
  const [alert] = (await discord.list(clanTag)).alerts;
  assert.equal(alert.sentAt, f.clock.value);
  await assert.rejects(discord.send('#GGG', alert.warId), { status: 409 });
  await assert.rejects(discord.send(clanTag, alert.warId, { channelId: '123456789012345670' }), { status: 409 });
  f.clock.value += 61000;
  f.war.clan.members[0].attacks = [
    { order: 2, attackerTag: '#PYP', defenderTag: '#QQY', stars: 3, destructionPercentage: 100 },
  ];
  f.war.clan.attacks++;
  await assert.rejects(discord.send(clanTag, alert.warId, { channelId: '123456789012345670' }), { status: 409 });
  assert.equal(f.posts.length, 1);
});
test('Discord no reintenta un envío incierto ni devuelve la URL privada', async t => {
  const f = await fixture(t);
  const { discord } = f.engine;
  await assert.rejects(discord.connect(clanTag, webhook.replace('discord.com', 'discord.com.invalid')), { status: 400 });
  await assert.rejects(discord.saveMember(clanTag, '#PYP', '@everyone'), { status: 400 });
  await discord.connect(clanTag, webhook);
  await discord.saveMember(clanTag, '#PYP', discordId);
  await discord.tick([clanTag]);
  assert.equal(f.posts.length, 0);
  await discord.setAutomatic(clanTag, true);
  f.failDiscord();
  await discord.tick([clanTag]);
  f.clock.value += 60000;
  await discord.tick([clanTag]);
  const state = await discord.list(clanTag);
  assert.equal(f.posts.length, 1);
  assert.match(state.alerts[0].error, /no confirmó/);
  assert.equal(state.alerts[0].sentAt, null);
  assert.doesNotMatch(JSON.stringify(state), /webhooks|xxxxxxxx/);
});
test('normaliza celulares como JobDelivery y rechaza entradas inválidas', () => {
  assert.equal(normalizeWhatsAppPhone('11 1234-5678'), '5491112345678');
  assert.equal(normalizeWhatsAppPhone('+54 11 1234 5678'), '5491112345678');
  assert.equal(normalizeWhatsAppPhone('0054 9 11 1234 5678'), '5491112345678');
  assert.equal(normalizeWhatsAppPhone('+34 612 345 678'), '34612345678');
  for (const invalid of [
    '',
    null,
    '123',
    'javascript:alert(1)',
    '<script>1234567890</script>',
    '+12345678901234567890',
  ])
    assert.equal(normalizeWhatsAppPhone(invalid), '');
});
test('mantiene a los jugadores con 0/2 y 1/2 desde el inicio de la guerra', async (t) => {
  const f = await fixture(t, { remaining: 24 * 3600000 });
  await f.engine.checkClan(clanTag, { background: true });
  const early = await f.store.list(clanTag);
  assert.deepEqual(early.reminders.map(row => [row.memberTag, row.attacksUsed, row.attackLimit, row.attacksLeft]),
    [['#PYP', 0, 2, 2], ['#PYY', 1, 2, 1]]);
  const id = early.reminders[0].id;
  await f.engine.checkClan(clanTag, { background: true, force: true });
  assert.equal(f.requests(), 1);
  const link = await f.engine.link(clanTag, id);
  assert.equal(f.requests(), 2);
  assert.match(link.message, /quedan 24 h/);
  assert.deepEqual((await f.store.list('#GGG')).reminders, []);
  f.clock.value += 22 * 3600000;
  await f.engine.checkClan(clanTag, { force: true });
  const { reminders: rows, preview } = await f.store.list(clanTag);
  assert.deepEqual(preview, []);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, id);
  assert.ok(rows[0].lastOpened);
  assert.match((await f.engine.link(clanTag, id)).message, /quedan 2 h/);
});
test('si solo queda un jugador con 1/2, WhatsApp y Discord lo incluyen y lo quitan al completar 2/2', async t => {
  const f = await fixture(t);
  const { discord } = f.engine;
  await f.store.removeContact(clanTag, '#PYP');
  await discord.connect(clanTag, webhook);
  await discord.saveMember(clanTag, '#PYY', discordId);
  await discord.setAutomatic(clanTag, true);
  await f.engine.checkClan(clanTag, { background: true });
  const { reminders } = await f.store.list(clanTag);
  assert.deepEqual(reminders.map(r => r.memberTag), ['#PYY']);
  const { id, warId } = reminders[0];
  await f.store.saveTemplate(clanTag, 'Ataques pendientes de {jugador}: {pendientes}');
  assert.equal((await f.engine.link(clanTag, id)).message, 'Ataques pendientes de Ya atacó: 1');
  await discord.tick([clanTag]);
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.posts[0].allowed_mentions.users, [discordId]);
  f.clock.value += 61000;
  f.war.clan.members[1].attacks.push(
    { order: 2, attackerTag: '#PYY', defenderTag: '#QQY', stars: 2, destructionPercentage: 70 },
  );
  f.war.clan.attacks++;
  await assert.rejects(discord.send(clanTag, warId, { channelId: '123456789012345670' }), { status: 409 });
  await assert.rejects(f.engine.link(clanTag, id), { status: 409 });
  assert.equal(f.posts.length, 1);
  assert.equal((await f.store.list(clanTag)).reminders.length, 0);
});
test('la vista previa de CWL incluye jugadores sin teléfono y se actualiza con el historial', async (t) => {
  const f = await fixture(t, { kind: 'cwl', remaining: 12 * 3600000 });
  await f.store.removeContact(clanTag, '#PYP');
  const { preview } = await f.store.list(clanTag);
  assert.equal(preview.length, 1);
  assert.equal(preview[0].kind, 'cwl');
  assert.equal(preview[0].round, 3);
  assert.equal(preview[0].attackLimit, 1);
  assert.equal(preview[0].memberTag, '#PYP');
  f.war.clan.members[0].attacks = [
    { order: 2, attackerTag: '#PYP', defenderTag: '#QQY', stars: 3, destructionPercentage: 100 },
  ];
  f.war.clan.attacks = 2;
  await f.history.saveSnapshot({ clanTag, kind: 'cwl', warTag: '#CWLP', war: f.war, round: 3 });
  assert.deepEqual((await f.store.list(clanTag)).preview, []);
});
test('CWL identifica al clan como oponente y excluye a quien ya usó su ataque', async (t) => {
  const f = await fixture(t, { kind: 'cwl', away: true, remaining: 12 * 3600000 });
  await f.engine.checkClan(clanTag, { force: true });
  const rows = (await f.store.list(clanTag)).reminders;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'cwl');
  assert.equal(rows[0].round, 3);
  const link = await f.engine.link(clanTag, rows[0].id);
  assert.equal(link.message, 'Hola Sin atacar, quedan 12 h para terminar la guerra y todavía no atacaste.');
  const custom = '⚔️ {jugador}, vamos por {clan}!\nQuedan {tiempo} en {guerra} contra {rival}. #1 & +';
  await f.store.saveTemplate(clanTag, custom);
  const next = await f.engine.link(clanTag, rows[0].id);
  assert.equal(next.message, '⚔️ Sin atacar, vamos por Mi clan!\nQuedan 12 h en la ronda 3 de CWL contra Rival. #1 & +');
  assert.equal(new URL(next.href).searchParams.get('text'), next.message);
  assert.equal((await f.store.list('#GGG')).template.text, (await f.store.list(clanTag)).template.defaultText);
});
test('preparación, guerra terminada, desactivación y ausencia de teléfono no generan enlaces', async (t) => {
  const f = await fixture(t);
  f.war.state = 'preparation';
  await f.engine.checkClan(clanTag, { force: true });
  assert.equal((await f.store.list(clanTag)).reminders.length, 0);
  f.war.state = 'inWar';
  await f.store.removeContact(clanTag, '#PYP');
  await f.store.removeContact(clanTag, '#PYY');
  await f.engine.checkClan(clanTag, { force: true });
  assert.equal((await f.store.list(clanTag)).reminders.length, 0);
  await f.store.saveContact(clanTag, '#PYP', '1112345678');
  await f.store.setEnabled(clanTag, false);
  await f.engine.checkClan(clanTag, { force: true });
  assert.equal((await f.store.list(clanTag)).reminders.length, 0);
});
test('actualizar no duplica recordatorios y el enlace se prepara sin afirmar entrega', async (t) => {
  const f = await fixture(t);
  await f.engine.checkClan(clanTag, { force: true });
  await f.engine.checkClan(clanTag, { force: true });
  let rows = (await f.store.list(clanTag)).reminders;
  assert.equal(rows.length, 2);
  const link = await f.engine.link(clanTag, rows[0].id);
  const url = new URL(link.href);
  assert.equal(url.origin, 'https://wa.me');
  assert.equal(url.pathname, '/5491112345678');
  assert.equal(url.searchParams.get('text'), link.message);
  assert.match(link.message, /2 h/);
  assert.equal('sent' in link, false);
  assert.equal('delivered' in link, false);
  rows = (await f.store.list(clanTag)).reminders;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].lastOpened, f.clock.value);
});
test('al abrir el chat, el primer ataque cambia el mensaje y el segundo bloquea el enlace', async (t) => {
  const f = await fixture(t);
  await f.engine.checkClan(clanTag, { force: true });
  const id = (await f.store.list(clanTag)).reminders[0].id;
  f.war.clan.members[0].attacks = [
    { order: 2, attackerTag: '#PYP', defenderTag: '#QQY', stars: 3, destructionPercentage: 100 },
  ];
  f.war.clan.attacks = 2;
  const link = await f.engine.link(clanTag, id);
  assert.equal(link.message, 'Hola Sin atacar, quedan 2 h para terminar la guerra y te falta un ataque.');
  const partial = (await f.store.list(clanTag)).reminders.find(row => row.id === id);
  assert.equal(partial.attacksLeft, 1);
  f.war.clan.members[0].attacks.push(
    { order: 3, attackerTag: '#PYP', defenderTag: '#QQY', stars: 1, destructionPercentage: 50 },
  );
  f.war.clan.attacks++;
  await assert.rejects(f.engine.link(clanTag, id), (e) => e.status === 409);
  assert.deepEqual((await f.store.list(clanTag)).reminders.map(row => row.memberTag), ['#PYY']);
});
test('no abre una guerra terminada ni una guerra distinta con el mismo clan', async (t) => {
  const f = await fixture(t);
  await f.engine.checkClan(clanTag, { force: true });
  const id = (await f.store.list(clanTag)).reminders[0].id;
  f.war.opponent.tag = '#GGG';
  await assert.rejects(f.engine.link(clanTag, id), (e) => e.status === 409);
  f.war.opponent.tag = '#QQQ';
  f.clock.value += 7200000;
  await assert.rejects(f.engine.link(clanTag, id), (e) => e.status === 409);
  assert.equal((await f.store.list(clanTag)).reminders.length, 0);
});
test('errores de conexión y datos incompletos no crean ni abren recordatorios falsos', async (t) => {
  const f = await fixture(t);
  f.war.clan.attacks = 2;
  await f.engine.checkClan(clanTag, { force: true });
  assert.equal((await f.store.list(clanTag)).reminders.length, 0);
  assert.match((await f.store.list(clanTag)).settings.lastError, /Faltan datos/);
  f.war.clan.attacks = 1;
  await f.engine.checkClan(clanTag, { force: true });
  const id = (await f.store.list(clanTag)).reminders[0].id;
  f.fail();
  await assert.rejects(f.engine.link(clanTag, id), (e) => e.status === 503);
});
test('no utiliza datos demo ni expone recordatorios de otro clan', async (t) => {
  const f = await fixture(t, { token: '' });
  await f.engine.checkClan(clanTag, { force: true });
  assert.equal((await f.store.list(clanTag)).reminders.length, 0);
  assert.equal(f.requests(), 0);
  await assert.rejects(f.engine.link('#GGG', 1), (e) => e.status === 404);
});
test('recordatorios, teléfonos y plantilla sobreviven al reinicio sin duplicarse', async () => {
  let h = createHistoryStore({ db: await testDatabase() });
  try {
    const now = Date.now(),
      war = {
        state: 'inWar',
        teamSize: 1,
        endTime: new Date(now + 3600000).toISOString(),
        clan: {
          tag: clanTag,
          name: 'Clan',
          stars: 0,
          attacks: 0,
          members: [{ tag: '#PYP', name: 'Jugador', mapPosition: 1 }],
        },
        opponent: { tag: '#QQQ', name: 'Rival', stars: 0, members: [] },
      };
    const saved = await h.saveSnapshot({ clanTag, kind: 'normal', war });
    let store = createReminderStore({ history: h });
    await store.saveTemplate(clanTag, '¡Vamos {jugador}! 💪');
    await store.saveContact(clanTag, '#PYP', '1112345678');
    const row = await h.db.one('SELECT * FROM history_wars WHERE id=?', saved.id);
    await store.apply(row, war);
    await h.close();
    h = createHistoryStore({ db: await testDatabase(false) });
    store = createReminderStore({ history: h });
    await store.apply(row, war);
    assert.equal((await store.list(clanTag)).contacts.length, 1);
    assert.equal((await store.list(clanTag)).template.text, '¡Vamos {jugador}! 💪');
    assert.equal((await store.list(clanTag)).reminders.length, 1);
  } finally {
    await h.close();
  }
});
test('el texto usa los minutos reales y codifica caracteres del mensaje', () => {
  const text = reminderText({
    name: 'Pepe & Ana',
    clanName: 'Clan #1',
    kind: 'normal',
    endTime: new Date(900000).toISOString(),
    now: 0,
  });
  assert.equal(text, 'Hola Pepe & Ana, quedan 15 min para terminar la guerra y todavía no atacaste.');
});
test('líder y colíder gestionan teléfonos y abren avisos durante la guerra, solo el líder los configura', async (t) => {
  const old = process.env.COC_API_TOKEN;
  process.env.COC_API_TOKEN = 'test-auth';
  t.after(() => {
    if (old === undefined) delete process.env.COC_API_TOKEN;
    else process.env.COC_API_TOKEN = old;
  });
  const f = await fixture(t, { remaining: 8 * 3600000 });
  let role = 'leader', rosterRole = 'leader';
  const { router, db } = createAuth({
    db: f.history.db,
    reminderStore: f.store,
    reminderEngine: f.engine,
    sendMail: async () => {},
    apiFetch: async (url) => ({
      ok: true,
      json: async () =>
        url.includes('/players/')
          ? { tag: '#PYP', role, clan: { tag: clanTag } }
          : {
              tag: clanTag,
              memberList: [
                { tag: '#PYP', name: 'Líder', role: rosterRole },
                { tag: '#PYY', name: 'Otro' },
              ],
            },
    }),
  });
  const cookie = 'test-cookie';
  await db.run(
    'INSERT INTO users(id,email,password,verified,player,clan) VALUES(1,?,?,?,?,?)',
    'test@example.com',
    'unused',
    1,
    '#PYP',
    clanTag,
  );
  await db.run(
    'INSERT INTO sessions VALUES(?,?,?)',
    createHash('sha256').update(cookie).digest('hex'),
    1,
    Date.now() + 60000,
  );
  const app = express();
  app.use('/api/auth', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  async function call(path, { method = 'GET', body, session = true } = {}) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/auth/' + path, {
      method,
      headers: {
        Origin: 'http://127.0.0.1:5173',
        Cookie: session ? 'cc_session=' + cookie : '',
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  }
  assert.equal((await call('reminders', { session: false })).status, 401);
  const data = await call('reminders?clanTag=%23GGG');
  assert.equal(data.status, 200);
  const discord = 'reminders/discord/%23PPP/';
  const configure = () => call(discord + 'channel', { method: 'PUT', body: { webhook } });
  assert.equal((await configure()).status, 200);
  assert.equal((await call(discord.replace('PPP', 'GGG') + 'channel', { method: 'DELETE' })).status, 409);
  const saveMessage = (text, tag = clanTag) =>
    call('reminders/template', { method: 'PUT', body: { clanTag: tag, text } });
  const { defaultText, maxLength } = data.body.template;
  assert.equal(data.body.template.text, defaultText);
  assert.equal((await saveMessage('Otro clan', '#GGG')).status, 409);
  for (const invalid of [null, 123, '   ', 'a'.repeat(maxLength + 1)])
    assert.equal((await saveMessage(invalid)).status, 400);
  assert.equal((await saveMessage('Mensaje fijo')).status, 200);
  assert.equal(data.body.clan.tag, clanTag);
  assert.equal(data.body.canManage, true);
  assert.equal(data.body.canOpen, true);
  assert.equal(data.body.contacts.length, 2);
  assert.equal(data.body.reminders.length, 2);
  assert.equal(
    (await call('reminders/contacts/%23GGG', { method: 'PUT', body: { phone: '1112345678' } })).status,
    400,
  );
  assert.equal((await call('reminders/settings', { method: 'PUT', body: { enabled: 'yes' } })).status, 400);
  const id = data.body.reminders[0].id;
  assert.equal((await call('reminders/' + id + '/open', { method: 'POST', body: {} })).body.message, 'Mensaje fijo');
  role = 'coLeader';
  assert.equal((await call('reminders')).status, 403);
  assert.equal((await saveMessage('Cambio sin permiso')).status, 403);
  const open = () => call('reminders/' + id + '/open', { method: 'POST', body: {} });
  assert.equal((await open()).status, 403);
  rosterRole = 'coLeader';
  const view = await call('reminders?clanTag=%23GGG&includeContacts=true');
  assert.equal(view.status, 200);
  assert.equal(view.body.clan.tag, clanTag);
  assert.equal(view.body.canManage, false);
  assert.equal(view.body.canOpen, true);
  assert.equal(view.body.template.text, 'Mensaje fijo');
  assert.equal((await saveMessage('  {jugador}, quedan {tiempo} en {guerra}.  ')).status, 200);
  assert.equal(view.body.canManageContacts, true);
  assert.equal(view.body.discord.channelId, '123456789012345670');
  assert.doesNotMatch(JSON.stringify(view.body), /webhooks|xxxxxxxx/);
  assert.equal((await configure()).status, 403);
  assert.equal((await call(discord + 'automatic', { method: 'PUT', body: { enabled: true } })).status, 403);
  const associate = () => call(discord + 'members/%23PYP', { method: 'PUT', body: { discordId } });
  assert.equal((await associate()).status, 200);
  const send = (channelId = view.body.discord.channelId) =>
    call(discord + 'send', { method: 'POST', body: { warId: data.body.reminders[0].warId, channelId } });
  assert.equal((await send('123456789012345679')).status, 409);
  assert.equal((await send()).body.mentions, 1);
  assert.match(f.posts[0].content, /Quedan 8 h/);
  assert.deepEqual(view.body.contacts, data.body.contacts);
  assert.deepEqual(view.body.members, data.body.members);
  assert.equal(view.body.reminders[0].memberTag, '#PYP');
  assert.ok(view.body.reminders[0].lastOpened);
  const contact = 'reminders/contacts/%23PYY';
  const save = (path, phone) => call(path, { method: 'PUT', body: { phone } });
  assert.equal((await call(contact, { method: 'DELETE' })).status, 200);
  assert.equal((await call('reminders')).body.contacts.length, 1);
  assert.equal((await save(contact, '1198765432')).status, 200);
  assert.equal((await save(contact, '1122334455')).status, 200);
  assert.equal((await f.store.contact(clanTag, '#PYY')).phone, '5491122334455');
  assert.equal((await save('reminders/contacts/%23GGG', '1122334455')).status, 400);
  const opened = await open();
  assert.equal(opened.status, 200);
  assert.equal(new URL(opened.body.href).pathname, '/5491112345678');
  assert.equal(opened.body.message, 'Sin atacar, quedan 8 h en la guerra normal.');
  assert.equal((await saveMessage(defaultText)).status, 200);
  assert.match((await open()).body.message, /^Hola Sin atacar, quedan 8 h/);
  const settings = await call('reminders/settings', { method: 'PUT', body: { enabled: false, role: 'leader' } });
  assert.equal(settings.status, 403);
  await f.store.setEnabled(clanTag, false);
  assert.equal((await open()).status, 409);
  await f.store.setEnabled(clanTag, true);
  role = rosterRole = 'member';
  assert.equal((await associate()).status, 403);
  assert.equal((await send()).status, 403);
  assert.equal((await saveMessage('Cambio de miembro')).status, 403);
  assert.equal((await call('reminders')).status, 403);
  assert.equal((await save(contact, '1122334455')).status, 403);
  assert.equal((await call(contact, { method: 'DELETE' })).status, 403);
  assert.equal((await call('reminders/' + id + '/open', { method: 'POST', body: {} })).status, 403);
});
