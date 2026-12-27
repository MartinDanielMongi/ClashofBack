import { rateLimit } from 'express-rate-limit';
import { clan } from './data.js';
import { supercellDenial } from './supercell-denial.js';

export const searchLimit = rateLimit({
  windowMs: 60000,
  limit: 30,
  legacyHeaders: false,
  message: { error: 'Demasiadas consultas. Reintentá en un momento.' },
});

function summary(c) {
  return {
    tag: c.tag,
    name: c.name,
    clanLevel: c.clanLevel,
    members: c.members,
    clanPoints: c.clanPoints,
    location: c.location?.name,
    badge: c.badgeUrls?.small,
  };
}

export function createClanSearch({ apiFetch = fetch, token = process.env.COC_API_TOKEN } = {}) {
  return async (req, res) => {
    const name = typeof req.query.name === 'string' ? req.query.name.trim() : '';
    const { after } = req.query;
    if ([...name].length < 3 || [...name].length > 50)
      return res.status(400).json({ error: 'Ingresá entre 3 y 50 caracteres para buscar por nombre.' });
    if (after !== undefined && (typeof after !== 'string' || !after || after.length > 1024))
      return res.status(400).json({ error: 'Página de resultados inválida.' });
    if (!token) {
      const items = clan.name.toLowerCase().includes(name.toLowerCase()) ? [summary(clan)] : [];
      return res.json({ mode: 'demo', items, after: null });
    }

    const params = new URLSearchParams({ name, limit: '50' });
    if (after) params.set('after', after);
    try {
      const response = await apiFetch('https://api.clashofclans.com/v1/clans?' + params, {
        headers: { Authorization: 'Bearer ' + token },
        signal: AbortSignal.timeout(10000),
      });
      if (response.status === 403)
        return res.status(403).json({ error: await supercellDenial(response) });
      if (!response.ok) {
        const error = {
          400: 'Revisá el nombre del clan e intentá nuevamente.',
          429: 'Demasiadas consultas. Reintentá en un momento.',
        }[response.status] ?? 'No se pudo consultar Clash of Clans.';
        return res.status(response.status).json({ error });
      }
      const { items, paging } = await response.json();
      if (!Array.isArray(items)) throw Error('Invalid response');
      const next = paging?.cursors?.after;
      res.json({
        mode: 'live', items: items.map(summary),
        after: typeof next === 'string' && next && next !== after ? next : null,
      });
    } catch {
      res.status(502).json({ error: 'No se pudo conectar con Clash of Clans.' });
    }
  };
}
