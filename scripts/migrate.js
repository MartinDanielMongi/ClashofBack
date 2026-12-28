import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { transfer } from './transfer.js';
import { openDatabase, tables, databaseUrl } from '../src/database/connection.js';
import { snapshot } from './backup-sqlite.js';

function readSQLite(dir) {
  const rows = new Map();
  for (const name of ['auth.sqlite', 'history.sqlite']) {
    const db = new DatabaseSync(join(dir, name), { readOnly: true });
    try {
      for (const { name: table } of db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all()) {
        if (!tables.includes(table) || rows.has(table)) throw Error('Tabla desconocida o duplicada en el origen');
        const data = db.prepare('SELECT * FROM ' + table).all();
        if (table === 'mail_limits')
          for (const row of data) {
            row.limit_key = row.key;
            delete row.key;
          }
        rows.set(table, data);
      }
    } finally {
      db.close();
    }
  }
  // Las versiones SQLite todavía no guardaban cierres de donaciones.
  if (!rows.has('donation_seasons')) rows.set('donation_seasons', []);
  if (!rows.has('prize_feeders')) rows.set('prize_feeders', []);
  if (!rows.has('reminder_templates')) rows.set('reminder_templates', []);
  for (const table of ['discord_channels', 'discord_members', 'discord_alerts', 'usage_opens', 'usage_accounts', 'usage_clans',
    'village_ranks', 'village_badges', 'village_scores', 'collection_items', 'collection_base_metadata', 'collection_sync',
    'history_log_sync', 'security_key_check', 'admin_mfa', 'admin_challenges', 'admin_sessions', 'security_events',
    'protected_contacts', 'protected_channels'])
    if (!rows.has(table)) rows.set(table, []);
  return rows;
}

async function migrate() {
  const remote = process.argv.includes('--railway');
  const target = remote ? process.env.RAILWAY_TARGET_URL : databaseUrl();
  if (!target) throw Error('Falta RAILWAY_TARGET_URL para copiar a Railway.');
  let source;
  if (remote) {
    if (target === databaseUrl()) throw Error('El origen y el destino coinciden.');
    const local = await openDatabase();
    try {
      source = await local.transaction(async (tx) => {
        const data = new Map();
        for (const table of tables) data.set(table, await tx.all('SELECT * FROM ' + table));
        return data;
      });
    } finally {
      await local.close();
    }
  } else {
    const dir = await snapshot();
    console.log('Respaldo validado:', dir);
    source = readSQLite(dir);
  }
  const dest = await openDatabase(target);
  try {
    const counts = await dest.transaction((tx) => transfer(tx, source, remote ? 'mysql' : 'sqlite'));
    if (counts) console.log('Importación verificada y confirmada:', counts);
  } finally {
    await dest.close();
  }
}
migrate().catch((error) => {
  console.error('Migración interrumpida:', error.code || error.message);
  process.exitCode = 1;
});
