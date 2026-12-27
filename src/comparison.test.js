import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createComparison, playerStats } from './comparison.js';
import express from 'express';
import { once } from 'node:events';
import { createAuth } from './auth.js';
import { createSupercellFetch } from './supercell-cache.js';

function makeClan(letter, name, count = 16) {
  const tag = '#' + letter.repeat(3);
  const memberList = Array.from({ length: count }, (_, i) => ({
    tag: '#' + letter + 'P' + '0289PYLQGRJCUV'[i % 14] + '0289'[Math.floor(i / 14)],
    name: name + ' ' + (i + 1),
    role: 'member',
    townHallLevel: i === 0 ? 5 : 17,
    trophies: 5000 - i,
    donations: 80,
  }));
  return { tag, name, members: count, memberList, clanLevel: 12, warWins: 50, clanPoints: 30000 };
}
const max = { village: 'home', level: 10, maxLevel: 10 };
function makePlayer(side, member, level = 10) {
  const unit = { ...max, level };
  return {
    ...member,
    clan: { tag: side.tag },
    heroes: [unit, unit, unit, unit],
    troops: [unit],
    spells: [unit],
    warStars: 900,
  };
}
function league(count = 16) {
  const mine = makeClan('Q', 'Guardianes', count);
  const other = makeClan('P', 'Dragones', count);
  const players = new Map();
  for (const side of [mine, other]) {
    for (const member of side.memberList)
      players.set(member.tag, makePlayer(side, member, side === mine ? 10 : 7));
  }
  const read = async (path) => {
    const [kind, tag] = decodeURIComponent(path).split('/');
    if (kind === 'players') return players.get(tag);
    if (kind === 'clans') return [mine, other].find((c) => c.tag === tag);
    throw Error(path);
  };
  const context = { clan: mine, profile: players.get(mine.memberList[0].tag) };
  return { mine, other, players, read, context };
}

test('la fuerza considera la aldea principal, cuatro héroes y topes', () => {
  const profile = {
    townHallLevel: 19,
    warStars: 3000,
    heroes: [max, max, max, max, { ...max, level: 1 }],
    troops: [max],
    spells: [max],
  };
  assert.equal(playerStats(profile).score, 100);
  profile.heroes = [max, { ...max, village: 'builderBase' }];
  assert.equal(playerStats(profile).heroes, 25);
  assert.equal(playerStats({ ...profile, heroes: [] }).heroes, 0);
  assert.throws(() => playerStats({ ...profile, spells: undefined }), { status: 503 });
  assert.throws(() => playerStats({ ...profile, warStars: undefined }), { status: 503 });
});

test('evalúa todo el clan, selecciona 15 por fuerza, invierte el favorito y reutiliza perfiles', async () => {
  const { mine, other, read, players, context } = league();
  let queries = 0;
  const compare = createComparison(async (path) => {
    if (path.startsWith('players/')) queries++;
    return read(path);
  });
  const result = await compare(context, other.tag);
  assert.equal(result.home.evaluated, 16);
  assert.equal(result.home.players.length, 15);
  assert.equal(result.away.players.length, 15);
  assert.ok(!result.home.players.some((p) => p.tag === mine.memberList[0].tag));
  assert.equal(result.favorite, mine.tag);
  assert.equal(queries, 31);
  const reverse = await compare({ clan: other, profile: players.get(other.memberList[0].tag) }, mine.tag);
  assert.equal(reverse.favorite, mine.tag);
  assert.equal(reverse.margin, result.margin);
  assert.deepEqual(reverse.home, result.away);
  assert.equal(queries, 31);
});

test('ofrece tamaños según el clan más chico y devuelve los suplentes en orden de fuerza', async () => {
  for (const [count, expected] of [
    [5, 5],
    [9, 5],
    [10, 10],
    [14, 10],
    [15, 15],
    [50, 15],
  ]) {
    const { read, other, context } = league(50);
    other.memberList.length = other.members = count;
    const result = await createComparison(read)(context, other.tag);
    assert.equal(result.size, expected);
    assert.deepEqual(
      result.sizes,
      Array.from({ length: Math.floor(count / 5) }, (_, i) => 5 * (i + 1)),
    );
    for (const team of [result.home, result.away]) {
      assert.equal(team.players.length, expected);
      const roster = [...team.players, ...team.reserves];
      assert.equal(new Set(roster.map((p) => p.tag)).size, team.evaluated);
      assert.ok(roster.every((p, i) => !i || p.score <= roster[i - 1].score));
      assert.ok(roster.every((p) => !('clanTag' in p) && !('troops' in p)));
    }
  }
});

test('una diferencia menor a un punto se muestra como pareja', async () => {
  const { other, players, read, context } = league();
  for (const m of other.memberList) players.set(m.tag, { ...makePlayer(other, m), warStars: 850 });
  const result = await createComparison(read)(context, other.tag);
  assert.equal(result.favorite, null);
  assert.ok(result.margin > 0 && result.margin < 1);
});

test('sin pronóstico si se repite clan, faltan miembros o hay perfiles desactualizados', async () => {
  const { mine, other, players, read, context } = league();
  const compare = createComparison(read);
  await assert.rejects(compare(context, mine.tag), { status: 400 });
  await assert.rejects(compare(context, '#BAD'), { status: 400 });
  const p = players.get(other.memberList[0].tag);
  p.clan = null;
  await assert.rejects(compare(context, other.tag), { status: 409 });
  p.clan = { tag: other.tag };
  p.heroes = undefined;
  await assert.rejects(compare(context, other.tag), { status: 503 });
  other.memberList.length = 4;
  other.members = 4;
  await assert.rejects(compare(context, other.tag), { status: 422 });
  await assert.rejects(compare({ clan: other }, mine.tag), { status: 422 });
});

test('detiene la cola ante límites de Supercell', async () => {
  const { other, read, context } = league();
  let calls = 0;
  const compare = createComparison(async (path) => {
    if (path.startsWith('players/')) {
      calls++;
      throw Object.assign(Error(), { status: 429 });
    }
    return read(path);
  });
  await assert.rejects(compare(context, other.tag), { status: 429 });
  assert.ok(calls <= 4);
});

test('la formación requiere liderazgo vigente en ambos perfiles y nunca usa el clan enviado como autorización', async (t) => {
  const { mine, other, context, read } = league(6);
  const user = { id: 1, player: context.profile.tag, verified: 1, clan: mine.tag };
  const old = process.env.COC_API_TOKEN;
  process.env.COC_API_TOKEN = 'test';
  let queries = 0;
  const { router } = createAuth({
    db: { one: async () => user, run: async () => ({ affectedRows: 1 }) },
    apiFetch: createSupercellFetch({
      fetchImpl: async (url) => ({ ok: true, json: () => read(url.split('/v1/')[1]) }),
    }),
    historyStore: {
      async recentPerformance(tag, kind) {
        queries++;
        assert.equal(tag, mine.tag);
        assert.equal(kind, 'cwl');
        return [];
      },
    },
  });
  const app = express();
  app.use('/api/auth', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    if (old === undefined) delete process.env.COC_API_TOKEN;
    else process.env.COC_API_TOKEN = old;
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/auth/formation/';
  const call = (tag = mine.tag, kind = 'cwl') =>
    fetch(url + encodeURIComponent(tag) + '?kind=' + kind, { headers: { Cookie: 'cc_session=test' } });
  assert.equal((await fetch(url + encodeURIComponent(mine.tag))).status, 401);
  assert.equal((await call()).status, 403);
  context.profile.role = 'coLeader';
  assert.equal((await call()).status, 403);
  mine.memberList[0].role = 'coLeader';
  assert.equal((await call(other.tag)).status, 403);
  assert.equal((await call(mine.tag, 'bad')).status, 400);
  assert.equal(queries, 0);
  context.profile.warPreference = 'out';
  const res = await call();
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.sizes, [5]);
  assert.equal(body.players.length, 6);
  assert.equal(body.players.find(m => m.tag === user.player).warPreference, 'out');
  context.profile.role = mine.memberList[0].role = 'leader';
  assert.equal((await call()).status, 200);
  context.profile.role = mine.memberList[0].role = 'admin';
  assert.equal((await call()).status, 403);
  assert.equal(queries, 2);
});

test('el Explorador compara dos clanes externos sin consultar el perfil ni el clan del usuario', async t => {
  const { mine, other, read } = league(12);
  const user = { id: 1, player: '#YYY', verified: 1, clan: '#GGG' };
  const old = process.env.COC_API_TOKEN;
  process.env.COC_API_TOKEN = 'test';
  const queries = [];
  const { router } = createAuth({
    db: { one: async () => user },
    apiFetch: createSupercellFetch({ fetchImpl: async url => {
      const path = url.split('/v1/')[1];
      queries.push(decodeURIComponent(path));
      return { ok: true, json: () => read(path) };
    } }),
  });
  const app = express();
  app.use('/api/auth', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    if (old === undefined) delete process.env.COC_API_TOKEN;
    else process.env.COC_API_TOKEN = old;
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/auth/compare/';
  const call = (pair = 'ppp/%23qqq') => fetch(url + pair, { headers: { Cookie: 'cc_session=test' } });
  assert.equal((await fetch(url + 'ppp/qqq')).status, 401);
  user.verified = 0;
  assert.equal((await call()).status, 403);
  user.verified = 1;
  assert.equal((await call('%23ppp/PPP')).status, 400);
  assert.equal((await call('BAD/QQQ')).status, 400);
  assert.deepEqual(queries, []);
  const res = await call();
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.home.tag, other.tag);
  assert.equal(data.away.tag, mine.tag);
  assert.deepEqual(data.sizes, [5, 10]);
  assert.equal(data.home.reserves.length, 2);
  assert.equal(data.away.reserves.length, 2);
  assert.equal(data.favorite, mine.tag);
  assert.equal(queries.length, 26);
  assert.ok(!queries.includes('players/#YYY') && !queries.includes('clans/#GGG'));
  user.clan = null;
  const reverse = await call('QQQ/PPP');
  assert.equal(reverse.status, 200);
  assert.deepEqual((await reverse.json()).away, data.home);
  // Al invertir los lados también se reutilizan ambos clanes, además de los 24 perfiles.
  assert.equal(queries.length, 26);
});

test('el Explorador comprueba la membresía vigente y acepta miembros sin privilegios', async (t) => {
  const { mine, other, read, context } = league();
  const user = { id: 1, player: context.profile.tag, verified: 1, clan: other.tag };
  const db = { one: async () => user, run: async () => ({ affectedRows: 1 }) };
  const old = process.env.COC_API_TOKEN;
  process.env.COC_API_TOKEN = 'test';
  const { router } = createAuth({
    db,
    apiFetch: async (url) => ({ ok: true, json: () => read(url.split('/v1/')[1]) }),
  });
  const app = express();
  app.use('/api/auth', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    if (old === undefined) delete process.env.COC_API_TOKEN;
    else process.env.COC_API_TOKEN = old;
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/auth/compare/%23ppp';
  const call = () => fetch(url, { headers: { Cookie: 'cc_session=test' } });
  assert.equal((await fetch(url)).status, 401);
  user.verified = 0;
  assert.equal((await call()).status, 403);
  user.verified = 1;
  const res = await call();
  assert.equal(res.status, 200);
  assert.equal((await res.json()).home.tag, mine.tag);
  context.profile.clan = null;
  assert.equal((await call()).status, 403);
});
