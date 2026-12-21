import mysql from 'mysql2/promise';
import { readFileSync } from 'node:fs';

export function databaseUrl(env = process.env) {
  const value = env.DATABASE_URL || env.MYSQL_URL;
  if (!value) throw Error('Falta DATABASE_URL o MYSQL_URL para MySQL.');
  return value;
}

function queries(client) {
  const run = async (sql, ...args) => (await client.execute(sql, args))[0];
  const all = run;
  const one = async (sql, ...args) => (await all(sql, ...args))[0];
  return { run, all, one };
}
export function connect(url = databaseUrl()) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw Error('URL de MySQL inválida.');
  }
  if (parsed.protocol !== 'mysql:' || !parsed.hostname || !parsed.username || !/^\/[\w-]+$/.test(parsed.pathname))
    throw Error('Revisá la configuración de MySQL.');
  const pool = mysql.createPool({
    host: parsed.hostname,
    port: Number(parsed.port || 3306),
    database: parsed.pathname.slice(1),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    charset: 'utf8mb4_bin',
    decimalNumbers: true,
    connectionLimit: 8,
    queueLimit: 100,
    connectTimeout: 10000,
    enableKeepAlive: true,
    flags: '-FOUND_ROWS',
    multipleStatements: false,
    ...(parsed.searchParams.get('ssl') === 'true' ? { ssl: { rejectUnauthorized: true } } : {}),
  });
  async function transaction(work, { retries = 0 } = {}) {
    // Reintentar solo transacciones sin efectos externos, tras rollback de InnoDB.
    for (let attempt = 0; ; attempt++) {
      try {
        return await once(work);
      } catch (error) {
        if (error.code !== 'ER_LOCK_DEADLOCK' || attempt >= retries) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1) + Math.random() * 15));
      }
    }
  }
  async function once(work) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const result = await work(queries(conn));
      await conn.commit();
      return result;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }
  return { ...queries(pool), transaction, close: () => pool.end() };
}
const definitions = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')
  .split(';')
  .map((s) => s.trim())
  .filter(Boolean);
export const tables = definitions
  .map((sql) => sql.match(/CREATE TABLE IF NOT EXISTS (\w+)/)[1])
  .filter((t) => t !== 'dark_of_clans_migrations');
export async function ensureSchema(db) {
  const existing = await db.all(
    'SELECT TABLE_NAME AS name FROM information_schema.tables WHERE TABLE_SCHEMA=DATABASE()',
  );
  if (existing.length && !existing.some((r) => r.name === 'dark_of_clans_migrations')) {
    throw Error('Usá una base vacía dedicada a Dark of Clans.');
  }
  const marker = definitions.at(-1);
  for (const statement of [marker, ...definitions.slice(0, -1)]) {
    await db.all(statement + ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin');
  }
}
export async function openDatabase(url) {
  const db = connect(url);
  try {
    await ensureSchema(db);
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}
