const dayMs = 86400000;
const dateOf = day => new Date(day * dayMs).toISOString().slice(0, 10);
const retention = 90;

export function createUsage(db, now = Date.now) {
  let lastCleanup;
  const today = () => Math.floor(now() / dayMs);

  async function cleanup(day) {
    if (lastCleanup === day) return;
    lastCleanup = day;
    for (const table of ['usage_opens', 'usage_accounts', 'usage_clans']) {
      await db.run('DELETE FROM ' + table + ' WHERE day_id < ?', day - retention + 1);
    }
  }

  // Solo datos de sesión del servidor y membresías confirmadas por Supercell.
  // El país es una estimación estadística y no participa en la autorización.
  async function record(req, { accountId, clanTag, opening = false }) {
    if (req.method === 'HEAD') return;
    const day = today();
    const hint = req.get('x-vercel-ip-country')?.toUpperCase();
    const country = /^[A-Z]{2}$/.test(hint ?? '') ? hint : 'ZZ';
    try {
      if (opening) {
        await db.run(
          'INSERT INTO usage_opens VALUES(?,?,1) ON DUPLICATE KEY UPDATE opens=opens+1',
          day, country,
        );
      }
      if (accountId) {
        await db.run(
          "INSERT INTO usage_accounts VALUES(?,?,?) ON DUPLICATE KEY UPDATE country=IF(?='ZZ',country,?)",
          day, accountId, country, country, country,
        );
        if (clanTag) {
          await db.run(
            'INSERT INTO usage_clans VALUES(?,?) ON DUPLICATE KEY UPDATE clan_tag=clan_tag',
            day, clanTag,
          );
        }
      }
      await cleanup(day);
    } catch {
      // Una falla de las métricas no debe impedir iniciar sesión o cargar el clan.
      console.warn('No se pudo registrar la actividad del sitio.');
    }
  }

  // Las cuentas anteriores a la exclusión todavía se pueden identificar.
  // Las aperturas y los clanes ya se guardaron como agregados sin cuenta.
  async function report(days, excludedAccountId = 0) {
    const end = today(), start = end - days + 1;
    const range = [start, end];
    return db.transaction(async tx => {
      const { firstDay } = await tx.one(
        `SELECT MIN(first_day) AS firstDay FROM (
           SELECT MIN(day_id) AS first_day FROM usage_opens
           UNION ALL SELECT MIN(day_id) FROM usage_accounts WHERE account_id <> ?
         ) first_seen`, excludedAccountId,
      );
      const { registered, linked } = await tx.one(
        "SELECT COUNT(*) AS registered, COUNT(CASE WHEN verified=1 AND player <> '' THEN 1 END) AS linked FROM users",
      );
      const { clans } = await tx.one(
        'SELECT COUNT(DISTINCT clan_tag) AS clans FROM usage_clans WHERE day_id BETWEEN ? AND ?', ...range,
      );
      const daily = new Map();
      const countries = new Map();
      const point = day => {
        if (!daily.has(day)) daily.set(day, { date: dateOf(day), opens: 0, accounts: 0, clans: 0 });
        return daily.get(day);
      };
      const place = country => {
        if (!countries.has(country)) countries.set(country, { country, opens: 0, accounts: 0 });
        return countries.get(country);
      };
      let opens = 0;
      for (const row of await tx.all('SELECT * FROM usage_opens WHERE day_id BETWEEN ? AND ?', ...range)) {
        point(row.day_id).opens += row.opens;
        place(row.country).opens += row.opens;
        opens += row.opens;
      }
      const dailyAccounts = await tx.all(
        'SELECT day_id, COUNT(*) AS total FROM usage_accounts WHERE day_id BETWEEN ? AND ? AND account_id <> ? GROUP BY day_id',
        ...range, excludedAccountId,
      );
      const dailyClans = await tx.all(
        'SELECT day_id, COUNT(*) AS total FROM usage_clans WHERE day_id BETWEEN ? AND ? GROUP BY day_id',
        ...range,
      );
      for (const row of dailyAccounts) point(row.day_id).accounts = row.total;
      for (const row of dailyClans) point(row.day_id).clans = row.total;

      // Cada cuenta aparece en un solo país, el último conocido del período.
      const groups = await tx.all(
        `WITH activity AS (
           SELECT country,
                  ROW_NUMBER() OVER (PARTITION BY account_id ORDER BY country='ZZ', day_id DESC) AS position_in_period,
                  COUNT(*) OVER (PARTITION BY account_id) AS active_days,
                  MAX(day_id) OVER (PARTITION BY account_id) - MIN(day_id) OVER (PARTITION BY account_id) AS span_days
           FROM usage_accounts WHERE day_id BETWEEN ? AND ? AND account_id <> ?
         )
         SELECT country, active_days, COUNT(*) AS total, SUM(span_days) AS elapsed
         FROM activity WHERE position_in_period=1 GROUP BY country, active_days`, ...range, excludedAccountId,
      );
      let accounts = 0, activeDays = 0, elapsed = 0;
      const frequency = [0, 0, 0, 0];
      for (const row of groups) {
        const n = row.active_days;
        accounts += row.total;
        activeDays += n * row.total;
        elapsed += Number(row.elapsed);
        frequency[n === 1 ? 0 : n <= 3 ? 1 : n <= 6 ? 2 : 3] += row.total;
        place(row.country).accounts += row.total;
      }
      const intervals = activeDays - accounts;
      const series = Array.from({ length: days }, (_, i) => point(start + i));
      return {
        days, start: dateOf(start), end: dateOf(end), registered, linked, opens, accounts, clans,
        since: firstDay == null ? null : dateOf(firstDay),
        returning: accounts - frequency[0], frequency,
        averageDays: accounts ? activeDays / accounts : null,
        averageGap: intervals ? elapsed / intervals : null,
        daily: series,
        countries: [...countries.values()].sort((a, b) => b.accounts - a.accounts || b.opens - a.opens),
      };
    });
  }
  return { record, report };
}
