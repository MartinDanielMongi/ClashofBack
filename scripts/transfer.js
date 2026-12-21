import { isDeepStrictEqual } from 'node:util';
import { tables } from '../src/database/connection.js';
function canonical(rows) {
  return rows.map((row) => JSON.stringify(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)))).sort();
}

export async function transfer(tx, source, mode) {
  const key = mode + '-v1';
  const previous = await tx.one(
    'SELECT details FROM dark_of_clans_migrations WHERE migration_id=? FOR UPDATE',
    key,
  );
  if (previous) {
    console.log('Esta importación ya se realizó. Sin cambios.', previous.details);
    return;
  }
  for (const table of tables) {
    if (!source.has(table)) throw Error('Falta en origen: ' + table);
    if (await tx.one('SELECT 1 FROM ' + table + ' LIMIT 1 FOR UPDATE'))
      throw Error('Destino con datos. No se sobrescribe ' + table);
  }
  const totals = {};
  for (const table of tables) {
    const rows = source.get(table);
    if (rows.length) {
      const columns = Object.keys(rows[0]);
      if (columns.some((c) => !/^\w+$/.test(c))) throw Error('Columna no válida');
      const sql =
        'INSERT INTO ' +
        table +
        ' (' +
        columns.map((c) => '\x60' + c + '\x60').join(',') +
        ') VALUES (' +
        columns.map(() => '?').join(',') +
        ')';
      for (const row of rows) await tx.run(sql, ...columns.map((k) => row[k]));
    }
    const copied = await tx.all('SELECT * FROM ' + table);
    if (!isDeepStrictEqual(canonical(rows), canonical(copied)))
      throw Error('Diferencias en ' + table + '. Se revierte la copia.');
    totals[table] = copied.length;
  }
  await tx.run('INSERT INTO dark_of_clans_migrations VALUES(?,?,?)', key, Date.now(), JSON.stringify(totals));
  return totals;
}
