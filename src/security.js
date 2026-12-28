import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';

const interval = 15 * 60000;
const day = 86400000;
export function createSecurity(db, now = Date.now) {
  let nextCleanup = 0;
  const throttled = new Map();
  async function record(type) {
    const at = now();
    // Los bloqueos repetidos no deben convertirse en una escritura por petición.
    if (['rate_limit', 'origin_rejected', 'access_denied'].includes(type)) {
      if (at < (throttled.get(type) || 0)) return;
      throttled.set(type, at + 60000);
    }
    try {
      await db.run(
        'INSERT INTO security_events VALUES(?,?,1,?) ON DUPLICATE KEY UPDATE occurrences=occurrences+1,last_at=GREATEST(last_at,VALUES(last_at))',
        Math.floor(at / interval) * interval, type, at,
      );
      if (at >= nextCleanup) {
        nextCleanup = at + day;
        await db.run('DELETE FROM security_events WHERE bucket<?', at - 30 * day);
      }
    } catch {
      console.warn('No se pudo registrar un evento de seguridad.');
    }
  }
  async function report(user) {
    const events = await db.all(
      'SELECT bucket,event_type AS type,occurrences AS total,last_at AS lastAt FROM security_events WHERE bucket>=? ORDER BY last_at DESC',
      now() - 7 * day,
    );
    const alerts = new Set(events.filter(e => e.lastAt >= now() - day &&
      (['login_failed', 'link_failed'].includes(e.type) ? e.total >= 5 :
        ['admin_failed', 'mfa_failed', 'rate_limit', 'origin_rejected', 'access_denied'].includes(e.type))));
    const { count } = await db.one('SELECT COUNT(*) AS count FROM sessions WHERE user=? AND expires>?', user, now());
    const { recovery } = await db.one('SELECT recovery FROM admin_mfa WHERE user=?', user);
    return { alerts: alerts.size, sessions: count, codes: JSON.parse(recovery).length,
      events: events.filter((e, i) => i < 60 || alerts.has(e)).map(e => ({ ...e, alert: alerts.has(e) })) };
  }
  return { record, report };
}

export function secureHttp(app, security, { general = 120, images = 600, health = 60 } = {}) {
  app.use(helmet({ contentSecurityPolicy: { directives: {
    defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'none'"],
  } } }));
  const limit = count => rateLimit({
    windowMs: 60000, limit: count, standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: 'Demasiadas consultas. Reintentá en un momento.' },
  });
  const queries = limit(general), assets = limit(images), checks = limit(health);
  app.use((req, res, next) => {
    res.on('finish', () => {
      if (res.statusCode === 429) void security.record('rate_limit');
    });
    const path = req.path.toLowerCase();
    const limiter = path.startsWith('/api/collection/images/') ? assets :
      path === '/api/health' ? checks : queries;
    limiter(req, res, next);
  });
}
