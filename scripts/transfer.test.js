import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDatabase } from '../src/database/testing.js';
import { tables } from '../src/database/connection.js';
import { transfer } from './transfer.js';

function fixtures() {
  const source = new Map(tables.map((t) => [t, []]));
  const add = (table, row) => source.get(table).push(row);
  const clan = '#QQQ',
    tag = '#PPP',
    now = Date.now(),
    user = 27;
  add('users', { id: user, email: 'test@example.org', password: 'salt:hash', verified: 1, player: tag, clan });
  for (const table of ['sessions', 'confirmations', 'password_resets'])
    add(table, { token: 'a'.repeat(64), user, expires: now });
  add('mail_limits', { limit_key: 'b'.repeat(64), sent: now });
  add('settings', { clan, note: '🏆 Nota con acentos' });
  add('reputation', { clan, tag, joined: now, present: 1, counter: 31, donated: 1131 });
  add('layouts', {
    id: 9,
    clan,
    th: 16,
    kind: 'Guerra',
    title: 'Muralla',
    url: 'https://link.clashofclans.com/es?action=OpenLayout&id=A',
    created: now,
  });
  add('prize_draws', {
    id: 15,
    clan,
    title: 'Pase',
    minimum: 0,
    participants: JSON.stringify([{ tag }]),
    winner: tag,
    created: now,
    delivered: null,
  });
  add('villages', { user, email_enabled: 1, summary: '{}' });
  add('village_alerts', {
    id: 4,
    user,
    kind: 'Laboratorio',
    name: 'Rayo',
    due: now,
    source: 'json',
    status: 'pending',
    attempts: 0,
    retry: 0,
  });
  add('tracked_clans', { clan_tag: clan, created_at: now, last_sync: null, warnings: '[]' });
  const end_time = new Date(now).toISOString();
  add('history_wars', {
    id: 22,
    clan_tag: clan,
    kind: 'cwl',
    war_key: '#WAR',
    war_tag: '#WAR',
    season: '2026-12',
    round_number: 1,
    opponent_tag: '#RRR',
    opponent_name: 'Rival',
    state: 'warEnded',
    end_time,
    start_time: null,
    team_size: 1,
    attack_limit: 1,
    outcome: 'win',
    coverage: 'final',
    payload: '{}',
    first_seen: now,
    last_seen: now,
  });
  add('history_members', { war_id: 22, tag, name: 'Líder', position: 1, townhall: 16, used: 1, remaining: 0 });
  add('history_attacks', {
    war_id: 22,
    attack_order: 1,
    attacker_tag: tag,
    defender_tag: '#YYY',
    defender_name: 'Rival',
    stars: 2,
    destruction: 87.5,
    duration: null,
  });
  add('reminder_settings', { clan_tag: clan, enabled: 1, last_checked: null, last_error: null });
  add('reminder_templates', { clan_tag: clan, message_text: '¡Vamos {jugador}! 💪' });
  add('reminder_contacts', { clan_tag: clan, member_tag: tag, phone: '5491100000000', updated_at: now });
  add('war_reminders', {
    id: 33,
    war_id: 22,
    clan_tag: clan,
    member_tag: tag,
    member_name: 'Líder',
    clan_name: 'Clan',
    end_time,
    status: 'expired',
    created_at: now,
    last_opened: null,
  });
  return source;
}

test('copia de tablas, rollback ante fallo, claves y bloqueo de una segunda importación', async (t) => {
  const db = await testDatabase();
  t.after(() => db.close());
  const data = fixtures();
  data.get('war_reminders')[0].war_id = 999;
  await assert.rejects(
    db.transaction((tx) => transfer(tx, data, 'test')),
    (err) => ['ER_NO_REFERENCED_ROW', 'ER_NO_REFERENCED_ROW_2'].includes(err.code),
  );
  assert.equal((await db.one('SELECT COUNT(*) n FROM users')).n, 0);
  data.get('war_reminders')[0].war_id = 22;
  // Confirmar la repetición sobre la misma conexión y revertir los datos sintéticos.
  const end = Error('rollback de prueba');
  await assert.rejects(
    db.transaction(async (tx) => {
      const counts = await transfer(tx, data, 'test');
      assert.equal(Object.values(counts).filter((n) => n === 1).length, 19);
      assert.equal((await tx.one('SELECT message_text FROM reminder_templates')).message_text, '¡Vamos {jugador}! 💪');
      assert.equal(await transfer(tx, data, 'test'), undefined);
      await assert.rejects(transfer(tx, data, 'other'), /Destino con datos/);
      assert.equal((await tx.one('SELECT note FROM settings')).note, '🏆 Nota con acentos');
      const next = await tx.run("INSERT INTO users(email,password) VALUES('second@example.org','test')");
      assert.ok(next.insertId > 27);
      throw end;
    }),
    (e) => e === end,
  );
});
