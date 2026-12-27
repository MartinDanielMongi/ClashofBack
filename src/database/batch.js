// Solo se arma la lista de marcadores. Los valores siguen pasando por execute de mysql2.
export async function insertRows(db, insert, rows, suffix = '') {
  if (!rows.length) return;
  const tuple = '(' + rows[0].map(() => '?').join(',') + ')';
  await db.run(insert + ' VALUES ' + rows.map(() => tuple).join(',') + suffix, ...rows.flat());
}
