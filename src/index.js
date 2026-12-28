import { supercellDenial } from './supercell-denial.js';
import { createSupercellFetch } from './supercell-cache.js';
import { createClanSearch, searchLimit } from './clan-search.js';
import { seasonStart } from './prizes.js';
import { databaseUrl, openDatabase } from './database/connection.js';
import { loadVault, protectStoredData } from './vault.js';
import { createSecurity, secureHttp } from './security.js';
import { createReminderStore, createReminderEngine } from './reminders.js';
import { createHistoryStore } from './history.js';
import { createHistoryCollector } from './history-collector.js';
import { createCwlRouter } from './cwl.js';
import { createAuth } from './auth.js';
import { createCollectionSync } from './collection-sync.js';
import { analyzeWar, demoWar } from './war.js';
import express from 'express';
import { clan, members, analyze } from './data.js';
const app = express();
const vault = await loadVault(databaseUrl());
const db = await openDatabase().catch((e) => {
  console.error('No se pudo conectar a MySQL:', e.code || e.message);
  process.exit(1);
});
if (process.env.RAILWAY_ENVIRONMENT_ID) app.set('trust proxy', 1);
try {
  await protectStoredData(db, vault);
} catch (error) {
  console.error('No se pudo completar la migración de seguridad. Revisá la clave original y la base de datos.',
    error.code ?? error.name);
  await db.close();
  process.exit(1);
}
const security = createSecurity(db);
secureHttp(app, security);
const history = createHistoryStore({ db });
const apiFetch = createSupercellFetch();
let auth;
const linkedClans = async () =>
  (
    await auth.db.all(
      'SELECT DISTINCT clan FROM users WHERE verified=1 AND player IS NOT NULL AND clan IS NOT NULL',
    )
  ).map((row) => row.clan);
const collector = createHistoryCollector({ history, apiFetch, listClans: linkedClans, archiveFetch: fetch });
const reminderStore = createReminderStore({ history });
const reminderEngine = createReminderEngine({ history, apiFetch, store: reminderStore, listClans: linkedClans });
const collectionSync = createCollectionSync({ db });
auth = createAuth({ db, security, apiFetch, historyStore: history, historyCollector: collector, reminderStore, reminderEngine, collectionSync });
for (const tag of await linkedClans()) await history.track(tag);
collector.start();
reminderEngine.start();
async function observeMembers() {
  for (const tag of await linkedClans().catch(() => []))
    await auth.refreshRoster(tag).catch(() => console.warn('No se pudo actualizar la reputación del clan.'));
}
function runAlerts() {
  void auth.village.tick().catch(() => console.warn('No se pudo procesar la cola de mejoras.'));
}
void observeMembers();
setInterval(observeMembers, 3600000).unref();
// Intentar una lectura extra a 1–2 minutos del cierre, sin depender de que haya usuarios conectados.
setInterval(() => {
  const now = Date.now();
  if (seasonStart(now + 60000) !== seasonStart(now + 120000)) void observeMembers();
}, 60000).unref();
runAlerts();
setInterval(runAlerts, 60000).unref();
function checkCollection() {
  void collectionSync.start().catch(() => console.warn('No se pudo iniciar la actualización del catálogo.'));
}
checkCollection();
setInterval(checkCollection, 60000).unref();
app.get('/api/collection/images/:id.webp', collectionSync.serveImage);
app.use('/api/auth', auth.router);
app.get('/api/clans', searchLimit, createClanSearch({ apiFetch }));
app.use('/api/clans', createCwlRouter({ sharedFetch: apiFetch, finalRounds: history.finalRounds,
  onResult: (tag, result) => history.saveLeague(tag, result) }));
app.get('/api/health', async (_, res) => {
  try {
    await db.one('SELECT 1');
    res.json({ status: 'ok', mode: process.env.COC_API_TOKEN ? 'live' : 'demo' });
  } catch {
    res.status(503).json({ status: 'unavailable' });
  }
});
app.get('/api/:kind/:tag', async (req, res) => {
  const { kind, tag } = req.params;
  if (!['clans', 'players'].includes(kind)) return res.status(404).json({ error: 'Recurso inexistente' });
  const normalized = '#' + tag.replace(/^#/, '').toUpperCase();
  if (!/^#[0289PYLQGRJCUV]{3,15}$/.test(normalized))
    return res.status(400).json({ error: 'Ingresá un tag válido de Clash of Clans.' });
  try {
    const demo = !process.env.COC_API_TOKEN;
    let data;
    if (demo)
      data =
        kind === 'clans'
          ? clan
          : { ...members[0], tag: normalized, expLevel: 214, warStars: 1250, clan: { name: clan.name } };
    else {
      const upstream = await apiFetch(
        'https://api.clashofclans.com/v1/' + kind + '/' + encodeURIComponent(normalized),
        { headers: { Authorization: 'Bearer ' + process.env.COC_API_TOKEN }, signal: AbortSignal.timeout(10000) },
      );
      if (upstream.status === 403)
        return res.status(403).json({ error: await supercellDenial(upstream) });
      if (!upstream.ok)
        return res.status(upstream.status).json({
          error:
            {
              404: 'No encontramos ese tag.',
              429: 'Demasiadas consultas. Reintentá en un momento.',
            }[upstream.status] ?? 'No se pudo consultar Clash of Clans.',
        });
      data = await upstream.json();
    }
    res.json({ mode: demo ? 'demo' : 'live', data, analysis: kind === 'clans' ? analyze(data) : null });
  } catch {
    res.status(502).json({ error: 'No se pudo conectar con Clash of Clans.' });
  }
});
app.get('/api/clans/:tag/currentwar', async (req, res) => {
  const tag = '#' + req.params.tag.replace(/^#/, '').toUpperCase();
  if (!/^#[0289PYLQGRJCUV]{3,15}$/.test(tag)) return res.status(400).json({ error: 'Ingresá un tag válido.' });
  try {
    const demo = !process.env.COC_API_TOKEN;
    let data = demoWar;
    if (!demo) {
      const response = await apiFetch(
        'https://api.clashofclans.com/v1/clans/' + encodeURIComponent(tag) + '/currentwar',
        { headers: { Authorization: 'Bearer ' + process.env.COC_API_TOKEN }, signal: AbortSignal.timeout(10000) },
      );
      if (!response.ok) {
        if (response.status === 403) {
          const profileResponse = await fetch('https://api.clashofclans.com/v1/clans/' + encodeURIComponent(tag), {
            headers: { Authorization: 'Bearer ' + process.env.COC_API_TOKEN },
            signal: AbortSignal.timeout(10000),
          });
          if (profileResponse.ok) {
            const profile = await profileResponse.json();
            if (profile.isWarLogPublic === false)
              return res.status(403).json({
                code: 'PRIVATE_WAR_LOG',
                error:
                  'El clan tiene el registro de guerras privado. El token y la IP funcionan. Un líder o colíder debe habilitar el registro público en la configuración del clan dentro del juego y luego actualizar esta sección.',
              });
          }
        }
        const body = await response.json().catch(() => ({}));
        return res.status(response.status).json({
          error:
            response.status === 403
              ? body.reason === 'accessDenied'
                ? 'No se puede acceder a la guerra: el registro puede ser privado. Revisá también el token y la IP autorizada.'
                : 'Acceso denegado a la guerra: revisá el registro público, el token y la IP autorizada.'
              : response.status === 429
                ? 'Demasiadas consultas. Intentá nuevamente en un momento.'
                : 'No se pudo obtener la guerra actual.',
        });
      }
      data = await response.json();
    }
    let historySaved = false,
      historyWarning;
    if (!demo)
      try {
        historySaved = (await history.saveSnapshot({ clanTag: tag, kind: 'normal', war: data, mode: 'live' }))
          .saved;
      } catch {
        historyWarning = 'No se pudo guardar la guerra en el historial.';
      }
    res.json({ mode: demo ? 'demo' : 'live', data, analysis: analyzeWar(data), historySaved, historyWarning });
  } catch {
    res.status(502).json({ error: 'No se pudo conectar para consultar la guerra. Intentá nuevamente.' });
  }
});
app.use((req, res) => res.status(404).json({ error: 'Ruta no encontrada.' }));
const port = Number(process.env.PORT || 3001);
app.listen(port, '0.0.0.0', () => console.log('API disponible en el puerto ' + port));
