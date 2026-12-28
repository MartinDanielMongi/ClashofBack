import { openDatabase, tables } from './connection.js';
import { randomBytes } from 'node:crypto';
import { createVault } from '../vault.js';

const testVault = createVault(randomBytes(32).toString('base64'));

// Las pruebas se ejecutan en serie y exclusivamente con una conexión de pruebas.
export async function testDatabase(reset = true) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw Error('Configurá TEST_DATABASE_URL con una base MySQL exclusiva para pruebas.');
  const test = new URL(url);
  if (
    !test.pathname.endsWith('test') ||
    test.pathname.length < 6 ||
    [process.env.DATABASE_URL, process.env.MYSQL_URL].some((v) => v && new URL(v).pathname === test.pathname)
  ) {
    throw Error('Se requiere una base de pruebas independiente con nombre terminado en test.');
  }
  const db = await openDatabase(url);
  db.vault = testVault;
  try {
    if (reset)
      await db.transaction(async (tx) => {
        if (await tx.one('SELECT 1 FROM dark_of_clans_migrations LIMIT 1'))
          throw Error('No se permite usar una base migrada en pruebas.');
        for (const table of [...tables].reverse()) await tx.run('DELETE FROM ' + table);
      });
    return db;
  } catch (e) {
    await db.close();
    throw e;
  }
}
