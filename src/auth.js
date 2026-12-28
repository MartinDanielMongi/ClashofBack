import { feederRosters } from './feeders.js';
import { createComparison, createRosterReader } from './comparison.js';
import { recommendFormation } from './formation.js';
import { createCommunity, invalid } from './community.js';
import { createVillage } from './village.js';
import { historyFilters } from './history.js';
import { analyze } from './data.js';
import express from 'express';
import { randomBytes, scrypt as derive, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { rateLimit } from 'express-rate-limit';
import { createMailer } from './mail.js';
import { supercellDenial } from './supercell-denial.js';
import { createSupercellFetch } from './supercell-cache.js';
import { createSecurity } from './security.js';
import { createAdminMfa } from './admin-mfa.js';
import { createUsage } from './usage.js';
import { createCollectionSync } from './collection-sync.js';
import { createVillageProfile, villageRating, villageRewards } from './village-profile.js';

const scrypt = promisify(derive);
const hash = (value) => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('hex');
const fail = (status, message) => Object.assign(new Error(message), { status });
const emailValue = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
const validEmail = (value) => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const validPassword = (value) => typeof value === 'string' && value.length >= 12 && value.length <= 128;
const validToken = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function achievementValue(achievements, name) {
  const value = achievements?.find((achievement) => achievement.name === name)?.value;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// scrypt v2. Se conservan los parámetros históricos sólo para comprobar hashes previos.
const passwordOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
async function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  return 'v2:' + salt + ':' + (await scrypt(password, salt, 64, passwordOptions)).toString('hex');
}

async function checkPassword(password, stored) {
  const legacy = /^[a-f0-9]{32}:[a-f0-9]{128}$/.test(stored);
  const modern = /^v2:[a-f0-9]{32}:[a-f0-9]{128}$/.test(stored);
  const [salt, digest] = legacy || modern ? stored.replace(/^v2:/, '').split(':') : ['0'.repeat(32), '0'.repeat(128)];
  const candidate = await scrypt(password, salt, 64, legacy ? { N: 16384, r: 8, p: 1 } : passwordOptions);
  return timingSafeEqual(candidate, Buffer.from(digest, 'hex')) && (legacy || modern);
}

export function createAuth({
  db,
  security = createSecurity(db),
  sendAdminCode,
  collectionSync = createCollectionSync({ db }),
  adminEmail = process.env.ADMIN_EMAIL,
  apiFetch = createSupercellFetch(),
  sendMail,
  origin = process.env.APP_ORIGIN || 'http://127.0.0.1:5173',
  production = process.env.NODE_ENV === 'production',
  historyStore,
  historyCollector,
  reminderStore,
  reminderEngine,
  reportMailError = (e) =>
    console.error('Envío de correo fallido:', e.code || 'MAIL_ERROR', e.providerStatus || ''),
} = {}) {
  origin = new URL(origin).origin;
  if (production && !origin.startsWith('https://')) throw Error('APP_ORIGIN debe usar HTTPS en producción');
  const mailer = createMailer();
  const send = sendMail ?? mailer.sendAccountEmail;
  const sendEnrollment = sendAdminCode ?? ((to, code) => mailer.deliver({
    to, subject: 'Dark of Clans · Activación de seguridad',
    text: 'Tu código para activar el autenticador es ' + code +
      '. Vence en 10 minutos. No lo compartas. Si no lo pediste, cambiá tu contraseña de Dark of Clans.',
  }));
  const community = createCommunity({ db, history: historyStore });
  const villageProfile = createVillageProfile({ db, community, history: historyStore });
  const village = createVillage({ db, deliver: mailer.deliver });
  const usage = createUsage(db);
  const ownerEmail = emailValue(adminEmail);
  const isOwnerAccount = user => validEmail(ownerEmail) && user?.email === ownerEmail;
  const isSiteAdmin = user => isOwnerAccount(user) && !!user.verified;

  // Esta preferencia solo se consulta en aperturas anónimas. Nunca concede permisos.
  function rememberExcludedBrowser(res) {
    res.cookie('cc_skip_opens', '1', {
      path: '/api/auth/me', httpOnly: true, secure: production, sameSite: 'strict',
      maxAge: 180 * 86400000,
    });
  }

  function recordUsage(req, res, user, activity = {}) {
    if (isOwnerAccount(user)) {
      if (user.verified) rememberExcludedBrowser(res);
      return;
    }
    if (!user && req.headers.cookie?.split(';').some(c => c.trim() === 'cc_skip_opens=1')) return;
    return usage.record(req, { ...activity, accountId: user?.id });
  }
  const router = express.Router();
  router.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    if (!['GET', 'HEAD'].includes(req.method) && req.get('origin') !== origin) {
      void security.record('origin_rejected');
      return res.status(403).json({ error: 'Origen de solicitud inválido.' });
    }
    next();
  });
  router.use(
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 100,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'Demasiadas solicitudes. Intentá en unos minutos.' },
    }),
  );
  const normalBody = express.json({ limit: '8kb' });
  const exportBody = express.json({ limit: '256kb' });
  router.use((req, res, next) =>
    (req.path.endsWith('/village/import') || req.path.endsWith('/draws') ? exportBody : normalBody)(
      req,
      res,
      next,
    ),
  );
  const attempts = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 15,
    legacyHeaders: false,
    message: { error: 'Demasiados intentos. Esperá 15 minutos.' },
  });
  const emailAttempts = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    legacyHeaders: false,
    message: { error: 'Demasiadas solicitudes de correo. Intentá más tarde.' },
  });
  const route = (fn) => async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (e) {
      next(e);
    }
  };
  const cookieToken = (req) =>
    req.headers.cookie
      ?.split(';')
      .map((v) => v.trim())
      .find((v) => v.startsWith('cc_session='))
      ?.slice(11);
  const session = async (req) => {
    const value = cookieToken(req);
    const user = value
      ? await db.one(
          `SELECT users.*,a.token AS mfa_session,f.user AS enrolled
           FROM sessions JOIN users ON users.id=sessions.user
           LEFT JOIN admin_sessions a ON a.token=sessions.token
           LEFT JOIN admin_mfa f ON f.user=users.id
           WHERE sessions.token=? AND sessions.expires>?`,
          hash(value),
          Date.now(),
        )
      : null;
    if (user && (isSiteAdmin(user) || user.enrolled) && !(user.enrolled && user.mfa_session)) return null;
    return user;
  };
  const requireUser = async (req) => {
    const user = await session(req);
    if (!user) throw fail(401, 'Iniciá sesión para continuar.');
    return user;
  };
  const publicUser = (user) => ({
    id: user.id,
    isSiteAdmin: isSiteAdmin(user),
    email: user.email,
    emailVerified: !!user.verified,
    playerTag: user.player,
    clanTag: user.clan,
  });
  const clearCookie = (res) =>
    res.clearCookie('cc_session', { path: '/', httpOnly: true, secure: production, sameSite: 'strict' });
  async function startSession(res, id, db, verifiedFactor = false) {
    const token = random();
    await db.run('DELETE FROM sessions WHERE expires<?', Date.now());
    await db.run('INSERT INTO sessions VALUES(?,?,?)', hash(token), id, Date.now() + 7 * 86400000);
    if (verifiedFactor) await db.run('INSERT INTO admin_sessions VALUES(?)', hash(token));
    res.cookie('cc_session', token, {
      httpOnly: true,
      secure: production,
      sameSite: 'strict',
      path: '/',
      maxAge: 7 * 86400000,
    });
  }
  const mfa = createAdminMfa({ db, startSession });
  async function reserveEmail(email, purpose) {
    const now = Date.now(),
      key = hash(purpose + ':' + email);
    await db.run('DELETE FROM mail_limits WHERE sent<?', now - 3600000);
    const result = await db.run(
      'INSERT INTO mail_limits VALUES(?,?) ON DUPLICATE KEY UPDATE sent=IF(sent<=?, ?, sent)',
      key,
      now,
      now - 60000,
      now,
    );
    return result.affectedRows > 0;
  }
  async function mail(user, purpose = 'verification') {
    const reset = purpose === 'reset',
      table = reset ? 'password_resets' : 'confirmations',
      token = random(),
      now = Date.now();
    await db.run(`DELETE FROM ${table} WHERE user=? OR expires<?`, user.id, now);
    await db.run(`INSERT INTO ${table} VALUES(?,?,?)`, hash(token), user.id, now + (reset ? 20 * 60000 : 3600000));
    // Fragmentos: los tokens no se envían en la URL HTTP ni como Referer.
    const url = origin + '/#' + (reset ? 'resetPassword' : 'verifyEmail') + '=' + token;
    try {
      return (await send(user.email, url, purpose)) ?? { delivery: 'sent' };
    } catch (e) {
      await db.run(`DELETE FROM ${table} WHERE token=?`, hash(token));
      throw e;
    }
  }
  async function coc(path, body, cache = 'default') {
    if (!process.env.COC_API_TOKEN)
      throw fail(503, 'La verificación requiere configurar la API real. No está disponible en modo demo.');
    let response;
    try {
      response = await apiFetch('https://api.clashofclans.com/v1/' + path, {
        method: body ? 'POST' : 'GET',
        cache,
        headers: { Authorization: 'Bearer ' + process.env.COC_API_TOKEN, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw fail(503, 'No se pudo verificar con Supercell. Reintentá más tarde.');
    }
    if (response.status === 429) throw fail(429, 'Supercell limitó las consultas. Esperá un minuto y reintentá.');
    if (response.status === 403) throw fail(503, await supercellDenial(response));
    if (!response.ok)
      throw fail(
        response.status === 404 ? 404 : 503,
        response.status === 404
          ? 'Jugador o clan no encontrado.'
          : 'No se pudo completar la consulta a Supercell. Reintentá más tarde.',
      );
    return response.json();
  }

  async function linkedUser(req) {
    const user = await requireUser(req);
    if (!user.verified || !user.player) throw fail(403, 'Verificá tu correo y vinculá tu aldea.');
    return user;
  }

  const freshRead = (path) => coc(path, undefined, 'reload');
  async function getPlayer(tag) {
    const profile = await freshRead('players/' + encodeURIComponent(tag));
    if (profile?.tag !== tag) throw fail(403, 'No se pudo confirmar la identidad del jugador.');
    return profile;
  }

  // El tag guardado permite programar capturas, pero jamás concede acceso.
  async function access(req, { dashboard = false } = {}) {
    const user = await linkedUser(req);
    const profile = await getPlayer(user.player);
    const tag = profile.clan?.tag;
    let clan = null,
      member = null;
    if (tag) {
      const path = 'clans/' + encodeURIComponent(tag);
      let current = dashboard ? await coc(path) : await freshRead(path);
      if (dashboard && (!Array.isArray(current?.memberList) ||
          !current.memberList.some((m) => m.tag === user.player && m.role === profile.role)))
        current = await freshRead(path);
      if (current?.tag === tag && Array.isArray(current.memberList)) {
        member = current.memberList.find((m) => m.tag === user.player);
        if (member) clan = current;
      }
    }
    const clanTag = clan?.tag ?? null;
    if (user.clan !== clanTag)
      await db.run('UPDATE users SET clan=? WHERE id=? AND player=?', clanTag, user.id, user.player);
    // Ante respuestas discrepantes, solo dar acceso de lectura.
    const role = clan ? (profile.role && profile.role === member.role ? profile.role : 'member') : null;
    return { user, profile, clan, role, isLeader: role === 'leader' };
  }

  async function membership(req) {
    const context = await access(req);
    if (!context.clan) throw fail(403, 'Necesitás pertenecer a un clan para acceder a esta sección.');
    return context;
  }

  async function admin(req) {
    const context = await membership(req);
    if (!context.isLeader) throw fail(403, 'Solo el líder actual puede administrar el clan.');
    return context;
  }

  const readRosters = createRosterReader(coc, { cacheStats: false });
  const compare = createComparison(coc, readRosters);
  router.get(
    '/formation/:tag',
    rateLimit({
      windowMs: 60000,
      limit: 12,
      legacyHeaders: false,
      message: { error: 'Esperá un minuto antes de volver a calcular la formación.' },
    }),
    route(async (req, res) => {
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const { clan, profile, role } = await membership(req);
      if (clan.tag !== req.params.tag || !['leader', 'coLeader'].includes(role))
        throw fail(403, 'Solo el líder y los colíderes de este clan pueden ver la formación.');
      const { kind } = historyFilters({ kind: req.query.kind });
      const roster = await readRosters([clan], profile, controller.signal);
      const rows = await historyStore.recentPerformance(clan.tag, kind);
      res.json(recommendFormation(roster, rows));
    }),
  );
  router.get(
    ['/compare/:tag', '/compare/:tag/:opponent'],
    rateLimit({
      windowMs: 60000,
      limit: 6,
      legacyHeaders: false,
      message: { error: 'Esperá un minuto antes de volver a comparar.' },
    }),
    route(async (req, res) => {
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const normalize = tag => '#' + tag.trim().replace(/^#/, '').toUpperCase();
      const tag = normalize(req.params.tag);
      if (req.params.opponent !== undefined) {
        await linkedUser(req);
        return res.json(await compare({ homeTag: tag }, normalize(req.params.opponent), controller.signal));
      }
      const context = await membership(req);
      res.json(await compare(context, tag, controller.signal));
    }),
  );

  router.post(
    '/register',
    attempts,
    route(async (req, res) => {
      const email = emailValue(req.body?.email),
        password = req.body?.password;
      if (!validEmail(email) || !validPassword(password))
        throw fail(400, 'Ingresá un email válido y una contraseña de 12 a 128 caracteres.');
      if (await db.one('SELECT id FROM users WHERE email=?', email))
        throw fail(409, 'No se pudo registrar ese email. Intentá iniciar sesión.');
      const digest = await passwordHash(password);
      let id;
      try {
        id = Number((await db.run('INSERT INTO users(email,password) VALUES(?,?)', email, digest)).insertId);
      } catch (error) {
        if (error.code !== 'ER_DUP_ENTRY') throw error;
        throw fail(409, 'No se pudo registrar ese email.');
      }
      await startSession(res, id, db);
      const user = await db.one('SELECT * FROM users WHERE id=?', id);
      await recordUsage(req, res, user);
      await reserveEmail(email, 'verification');
      let result;
      try {
        result = await mail(user);
      } catch (e) {
        reportMailError(e);
      }
      res.status(201).json({
        user: publicUser(user),
        emailSent: result?.delivery === 'sent',
        message:
          result?.delivery === 'sent'
            ? 'Cuenta creada. Te enviamos el correo de verificación.'
            : result?.delivery === 'outbox'
              ? 'Cuenta creada. El enlace está en el buzón local de desarrollo.'
              : 'La cuenta fue creada, pero no se pudo enviar el correo. Intentá reenviarlo en un minuto.',
      });
    }),
  );
  router.post(
    '/login',
    attempts,
    route(async (req, res) => {
      const email = emailValue(req.body?.email),
        password = req.body?.password;
      if (typeof password !== 'string' || password.length > 128) throw fail(400, 'Credenciales inválidas.');
      const user = await db.one('SELECT * FROM users WHERE email=?', email);
      if (!(await checkPassword(password, user?.password))) {
        await security.record(email === ownerEmail && ownerEmail ? 'admin_failed' : 'login_failed');
        throw fail(401, 'Email o contraseña incorrectos.');
      }
      const upgraded = user.password.startsWith('v2:') ? null : await passwordHash(password);
      const challenge = await db.transaction(async (tx) => {
        const current = await tx.one('SELECT * FROM users WHERE id=? FOR UPDATE', user.id);
        if (current?.password !== user.password || current.verified !== user.verified)
          throw fail(401, 'Email o contraseña incorrectos.');
        if (upgraded) await tx.run('UPDATE users SET password=? WHERE id=?', upgraded, user.id);
        const enrolled = await tx.one('SELECT 1 FROM admin_mfa WHERE user=?', user.id);
        if (isSiteAdmin(current) || enrolled) return mfa.begin(tx, current, !!enrolled);
        await startSession(res, user.id, tx);
      });
      if (challenge) {
        if (challenge.code) {
          if (!(await reserveEmail(email, 'admin_setup'))) throw fail(429, 'Esperá un minuto antes de reenviar el correo.');
          try {
            await sendEnrollment(email, challenge.code);
          } catch (e) {
            await db.run('DELETE FROM admin_challenges WHERE token=?', hash(challenge.mfa.challenge));
            reportMailError(e);
            throw fail(503, 'No se pudo enviar el correo. Intentá reenviarlo más tarde.');
          }
        }
        return res.json({ mfa: challenge.mfa });
      }
      await recordUsage(req, res, user);
      res.json({ user: publicUser(user) });
    }),
  );
  router.post('/mfa', attempts, route(async (req, res) => {
    const result = await mfa.complete(res, req.body, isSiteAdmin);
    if (result.error) {
      await security.record('mfa_failed');
      return res.status(result.expired ? 410 : 401).json(result);
    }
    if (result.setup) return res.json({ setup: result.setup });
    await security.record(result.enrolled ? 'mfa_enrolled' : 'admin_login');
    await recordUsage(req, res, result.user);
    res.json({ user: publicUser(result.user) });
  }));
  router.get(
    '/me',
    route(async (req, res) => {
      const user = await session(req);
      await recordUsage(req, res, user, { opening: true });
      res.json({ user: user ? publicUser(user) : null });
    }),
  );
  async function requireSiteAdmin(req) {
    const user = await requireUser(req);
    if (!isSiteAdmin(user) || !user.mfa_session) {
      await security.record('access_denied');
      throw fail(403, 'No tenés acceso al panel de administración.');
    }
    return user;
  }
  router.get('/admin/security', route(async (req, res) => {
    const user = await requireSiteAdmin(req);
    res.json(await security.report(user.id));
  }));
  router.post('/admin/security/revoke', attempts, route(async (req, res) => {
    const user = await requireSiteAdmin(req);
    await db.transaction(async tx => {
      await tx.one('SELECT id FROM users WHERE id=? FOR UPDATE', user.id);
      await tx.run('DELETE FROM sessions WHERE user=? AND token<>?', user.id, hash(cookieToken(req)));
      await tx.run('DELETE FROM admin_challenges WHERE user=?', user.id);
    });
    await security.record('revoked');
    res.json({ ok: true });
  }));
  router.get('/admin/collection', route(async (req, res) => {
    await requireSiteAdmin(req);
    res.json(await collectionSync.status());
  }));
  router.post('/admin/collection', route(async (req, res) => {
    await requireSiteAdmin(req);
    const job = await collectionSync.start(true);
    res.status(job ? 202 : 200).json(await collectionSync.status());
  }));
  router.get('/village/catalog', route(async (req, res) => {
    await linkedUser(req);
    res.json({ items: await collectionSync.list({ includeBase: true }) });
  }));
  router.get(
    '/admin/usage',
    route(async (req, res) => {
      const user = await requireSiteAdmin(req);
      const days = req.query.days ?? '30';
      if (!['7', '30', '90'].includes(days)) throw fail(400, 'Período inválido.');
      res.json(await usage.report(Number(days), user.id));
    }),
  );
  router.post(
    '/logout',
    route(async (req, res) => {
      const token = cookieToken(req);
      if (token) await db.run('DELETE FROM sessions WHERE token=?', hash(token));
      clearCookie(res);
      res.json({ ok: true });
    }),
  );
  router.post(
    '/verify-email',
    attempts,
    route(async (req, res) => {
      const user = await requireUser(req),
        token = req.body?.token;
      if (!validToken(token)) throw fail(400, 'Enlace inválido.');
      await db.transaction(async (db) => {
        const row = await db.one(
          'SELECT * FROM confirmations WHERE token=? AND user=? AND expires>? FOR UPDATE',
          hash(token),
          user.id,
          Date.now(),
        );
        if (!row) throw fail(400, 'El enlace es inválido o venció.');
        await db.run('UPDATE users SET verified=1 WHERE id=?', user.id);
        await db.run('DELETE FROM confirmations WHERE user=?', user.id);
      });
      const verifiedUser = { ...user, verified: 1 };
      if (isSiteAdmin(verifiedUser)) {
        rememberExcludedBrowser(res);
        clearCookie(res);
        return res.json({ user: null, loginRequired: true });
      }
      res.json({ user: publicUser(verifiedUser) });
    }),
  );
  router.post(
    '/resend-email',
    emailAttempts,
    route(async (req, res) => {
      const user = await requireUser(req);
      if (user.verified) return res.json({ message: 'Tu correo ya está verificado.' });
      if (!(await reserveEmail(user.email, 'verification')))
        throw fail(429, 'Esperá un minuto antes de reenviar el correo.');
      let result;
      try {
        result = await mail(user);
      } catch (e) {
        reportMailError(e);
        throw fail(503, 'No se pudo enviar el correo. Intentá más tarde.');
      }
      res.json({
        message:
          result.delivery === 'sent'
            ? 'Te enviamos un nuevo correo de verificación.'
            : 'El enlace está en el buzón local de desarrollo.',
      });
    }),
  );
  router.post(
    '/forgot-password',
    emailAttempts,
    route(async (req, res) => {
      const email = emailValue(req.body?.email);
      if (!validEmail(email)) throw fail(400, 'Ingresá un email válido.');
      const generic = {
        message:
          'Si existe una cuenta con ese email, recibirás un enlace para recuperar tu contraseña. Revisá también spam.',
      };
      if (!(await reserveEmail(email, 'reset'))) return res.json(generic);
      const user = await db.one('SELECT id,email FROM users WHERE email=?', email);
      if (user)
        try {
          await mail(user, 'reset');
        } catch (e) {
          reportMailError(e);
        }
      res.json(generic);
    }),
  );
  router.post(
    '/reset-password',
    attempts,
    route(async (req, res) => {
      const { token, password } = req.body ?? {};
      if (!validToken(token)) throw fail(400, 'El enlace es inválido o venció. Solicitá uno nuevo.');
      if (!validPassword(password)) throw fail(400, 'La contraseña debe tener de 12 a 128 caracteres.');
      const tokenHash = hash(token);
      if (!(await db.one('SELECT user FROM password_resets WHERE token=? AND expires>?', tokenHash, Date.now())))
        throw fail(400, 'El enlace es inválido o venció. Solicitá uno nuevo.');
      const digest = await passwordHash(password);
      // El bloqueo de la fila asegura que el token solo se consuma una vez.
      await db.transaction(async (db) => {
        const row = await db.one(
          'SELECT user FROM password_resets WHERE token=? AND expires>? FOR UPDATE',
          tokenHash,
          Date.now(),
        );
        if (!row) throw fail(400, 'El enlace es inválido o venció. Solicitá uno nuevo.');
        await db.run('UPDATE users SET password=? WHERE id=?', digest, row.user);
        await db.run('DELETE FROM sessions WHERE user=?', row.user);
        await db.run('DELETE FROM admin_challenges WHERE user=?', row.user);
        await db.run('DELETE FROM password_resets WHERE user=?', row.user);
        await db.run('DELETE FROM confirmations WHERE user=?', row.user);
      });
      clearCookie(res);
      res.json({
        message:
          'Contraseña actualizada. Cerramos las sesiones anteriores. Iniciá sesión con tu nueva contraseña.',
      });
    }),
  );
  router.post(
    '/link-player',
    attempts,
    route(async (req, res) => {
      const user = await requireUser(req);
      if (!user.verified) throw fail(403, 'Primero verificá tu correo.');
      const tag =
          typeof req.body?.tag === 'string' ? '#' + req.body.tag.trim().replace(/^#/, '').toUpperCase() : '',
        token = req.body?.token;
      if (
        !/^#[0289PYLQGRJCUV]{3,15}$/.test(tag) ||
        typeof token !== 'string' ||
        !token.trim() ||
        token.length > 128
      )
        throw fail(400, 'Ingresá un tag y token del juego válidos.');
      if (user.player && user.player !== tag) throw fail(409, 'Esta cuenta ya tiene un jugador vinculado.');
      const check = await coc('players/' + encodeURIComponent(tag) + '/verifytoken', { token: token.trim() });
      if (check.status !== 'ok') {
        await security.record('link_failed');
        throw fail(403, 'El token del jugador es inválido o venció. Generá uno nuevo en el juego.');
      }
      const profile = await getPlayer(tag);
      const clanTag = profile.clan?.tag ?? null;
      try {
        await db.run(
          'UPDATE users SET player=?,clan=? WHERE id=? AND (player IS NULL OR player=?)',
          tag,
          clanTag,
          user.id,
          tag,
        );
        if ((await db.one('SELECT player FROM users WHERE id=?', user.id)).player !== tag)
          throw fail(409, 'Jugador ya asociado.');
      } catch (error) {
        if (error.code !== 'ER_DUP_ENTRY') throw error;
        throw fail(409, 'Ese jugador ya está vinculado a otra cuenta.');
      }
      res.json({
        user: publicUser({ ...user, player: tag, clan: clanTag }),
        clan: clanTag ? { tag: clanTag, name: profile.clan.name } : null,
      });
    }),
  );
  router.get(
    '/dashboard',
    route(async (req, res) => {
      const { user, profile, clan, role, isLeader } = await access(req, { dashboard: true });
      await recordUsage(req, res, user, { clanTag: clan?.tag });
      let standings = null;
      if (clan) {
        const observed = await community.observe(clan);
        if (observed && req.query.village === '1') {
          try {
            standings = await villageProfile(clan, user.player);
          } catch (err) {
            console.warn('No se pudieron calcular los puestos de la aldea.', err.code ?? err.name);
          }
        }
        if (historyStore) {
          await historyStore.track(clan.tag);
          if (historyCollector) void historyCollector.sync(clan.tag).catch(() => {});
        }
      }
      const { tag, name, townHallLevel, expLevel, trophies, warStars, bestTrophies,
        attackWins, defenseWins, donations, donationsReceived } = profile;
      const league = profile.leagueTier?.name ? profile.leagueTier : profile.league;
      const leagueIcons = league?.iconUrls ?? profile.league?.iconUrls;
      const player = {
        tag, name, townHallLevel, expLevel, trophies, warStars, bestTrophies,
        league: league?.name ? { name: league.name, icon: leagueIcons?.small ?? leagueIcons?.tiny ?? leagueIcons?.medium } : null,
        attackWins, defenseWins, donations, donationsReceived,
        lifetimeAttackWins: achievementValue(profile.achievements, 'Conqueror'),
        lifetimeDefenseWins: achievementValue(profile.achievements, 'Unbreakable'),
        heroes: (profile.heroes ?? []).filter(h => h.village === 'home')
          .map(({ name, level, maxLevel }) => ({ name, level, maxLevel })),
      };
      const rating = req.query.village === '1' ? villageRating(profile, standings) : null;
      res.json({
        mode: 'live',
        standings,
        player,
        ...(rating && { rating, rewards: await villageRewards(db, player, rating) }),
        role,
        isLeader,
        data: clan,
        analysis: clan ? analyze(clan) : null,
        membershipPending: !!profile.clan?.tag && !clan,
        deadlines: (await village.list(user.id)).alerts.map((a) => a.due),
      });
    }),
  );

  // Estas operaciones pertenecen al usuario, incluso si está sin clan.
  async function villageTools(req, res, next, user, path) {
    const input = req.body ?? {};
    const op = req.method + ' ' + path;
    if (op === 'POST /import') await village.sync(user, input);
    else if (op === 'PUT /email') await village.configure(user.id, input.enabled);
    else if (op === 'POST /alerts') await village.manual(user.id, input);
    else if (req.method === 'DELETE' && /^\/alerts\/\d+$/.test(path))
      await village.remove(user.id, Number(path.split('/').at(-1)));
    else if (op !== 'GET /') return next();
    res.json(await village.list(user.id));
  }
  router.use('/village', async (req, res, next) => villageTools(req, res, next, await linkedUser(req), req.path));

  router.use('/tools/:tag', async (req, res, next) => {
    const { user, clan, isLeader, role } = await membership(req);
    const isLeaderOrCoLeader = isLeader || role === 'coLeader';
    if (clan.tag !== req.params.tag) invalid('Cambiaste de clan. Actualizá el panel.', 409);
    const { path, method } = req;
    // Compatibilidad con pestañas abiertas antes de separar las rutas personales.
    if (path === '/village' || path.startsWith('/village/'))
      return villageTools(req, res, next, user, path.slice('/village'.length) || '/');
    const drawing = method === 'POST' && path === '/draws';
    const addingBase = method === 'POST' && path === '/bases';
    const configureFeeders = method === 'PUT' && path === '/feeders';
    if (method !== 'GET' && !isLeader) {
      if (!drawing && !addingBase) throw fail(403, 'Solo el líder puede realizar esta acción.');
      if (!isLeaderOrCoLeader)
        throw fail(403, 'Solo el líder y los colíderes pueden ' + (drawing ? 'sortear.' : 'agregar bases.'));
    }
    const input = req.body ?? {},
      id = Number(path.split('/').at(-1));
    const ranking = await community.ranking(clan);
    const boards =
      req.query.prizes === '1' || path.startsWith('/draws') || configureFeeders
        ? await community.boards(clan.tag, ranking)
        : undefined;
    if (configureFeeders && !Array.isArray(input.tags)) invalid('Faltan los tags de las canteras.');
    const feeders = boards
      ? await feederRosters(db, clan.tag, method === 'GET' ? coc : freshRead, configureFeeders ? input.tags : undefined)
      : undefined;
    if (addingBase) await community.saveBase(clan.tag, input);
    else if (method === 'DELETE' && /^\/bases\/\d+$/.test(path)) await community.removeBase(clan.tag, id);
    else if (drawing) await community.draw(clan.tag, ranking, input, boards);
    else if (method === 'PUT' && /^\/draws\/\d+$/.test(path)) await community.delivered(clan.tag, id);
    else if (!configureFeeders && (method !== 'GET' || path !== '/')) return next();
    res.json({
      ranking, boards, isLeader, feeders,
      canDraw: isLeaderOrCoLeader,
      canAddBase: isLeaderOrCoLeader,
      ...(await community.list(clan.tag)),
    });
  });

  async function refreshRoster(tag) {
    const clan = await freshRead('clans/' + encodeURIComponent(tag));
    if (clan.tag === tag && await community.observe(clan)) await villageProfile(clan);
  }
  function requireReminders() {
    if (!reminderStore || !reminderEngine) throw fail(503, 'Los recordatorios no están disponibles.');
  }
  async function reminderAccess(req) {
    const context = await membership(req);
    if (!context.isLeader && context.role !== 'coLeader')
      throw fail(403, 'Solo el líder y los colíderes pueden gestionar teléfonos y abrir recordatorios.');
    requireReminders();
    return context;
  }
  router.get(
    '/reminders',
    route(async (req, res) => {
      const { clan, isLeader } = await reminderAccess(req);
      await reminderEngine.checkClan(clan.tag);
      res.json({
        ...(await reminderStore.list(clan.tag)),
        discord: await reminderEngine.discord.list(clan.tag),
        canManage: isLeader,
        canManageContacts: true,
        canOpen: true,
        members: (clan.memberList ?? []).map(({ tag, name }) => ({ tag, name })),
        clan: { tag: clan.tag, name: clan.name },
      });
    }),
  );
  function discordRoute(handler, leaderOnly = false) {
    return route(async (req, res) => {
      const { clan, isLeader } = await reminderAccess(req);
      if (leaderOnly && !isLeader) throw fail(403, 'Solo el líder puede configurar el canal de Discord.');
      if (req.params.clan !== clan.tag) throw fail(409, 'Cambiaste de clan. Actualizá el panel.');
      const result = await handler(reminderEngine.discord, clan, req);
      res.json(result ?? { ok: true });
    });
  }
  const discordPath = '/reminders/discord/:clan';
  router.put(discordPath + '/channel', discordRoute((discord, clan, req) =>
    discord.connect(clan.tag, req.body?.webhook), true));
  router.delete(discordPath + '/channel', discordRoute(async (discord, clan) => {
    await discord.disconnect(clan.tag);
  }, true));
  router.put(discordPath + '/automatic', discordRoute((discord, clan, req) =>
    discord.setAutomatic(clan.tag, req.body?.enabled), true));
  router.put(discordPath + '/members/:member', discordRoute(async (discord, clan, req) => {
    const tag = req.params.member.toUpperCase();
    if (!clan.memberList.some(member => member.tag === tag))
      throw fail(400, 'El jugador no pertenece al clan.');
    await discord.saveMember(clan.tag, tag, req.body?.discordId);
  }));
  router.delete(discordPath + '/members/:member', discordRoute(async (discord, clan, req) => {
    await discord.removeMember(clan.tag, req.params.member.toUpperCase());
  }));
  router.post(discordPath + '/send', discordRoute((discord, clan, req) =>
    discord.send(clan.tag, req.body?.warId, { channelId: req.body?.channelId })));
  router.put(
    '/reminders/template',
    route(async (req, res) => {
      const { clan } = await reminderAccess(req);
      if (req.body?.clanTag !== clan.tag) throw fail(409, 'Cambiaste de clan. Actualizá el panel.');
      res.json(await reminderStore.saveTemplate(clan.tag, req.body.text));
    }),
  );
  router.put(
    '/reminders/settings',
    route(async (req, res) => {
      const { clan } = await admin(req);
      requireReminders();
      if (typeof req.body?.enabled !== 'boolean') throw fail(400, 'Indicá si los recordatorios están activos.');
      await reminderStore.setEnabled(clan.tag, req.body.enabled);
      if (req.body.enabled) await reminderEngine.checkClan(clan.tag, { force: true });
      res.json({ ok: true });
    }),
  );
  router.put(
    '/reminders/contacts/:tag',
    route(async (req, res) => {
      const { clan } = await reminderAccess(req);
      const tag = req.params.tag.toUpperCase();
      if (!clan.memberList?.some((member) => member.tag === tag))
        throw fail(400, 'El jugador no pertenece al clan.');
      await reminderStore.saveContact(clan.tag, tag, req.body?.phone);
      await reminderEngine.checkClan(clan.tag, { force: true });
      res.json({ ok: true });
    }),
  );
  router.delete(
    '/reminders/contacts/:tag',
    route(async (req, res) => {
      const { clan } = await reminderAccess(req);
      await reminderStore.removeContact(clan.tag, req.params.tag.toUpperCase());
      res.json({ ok: true });
    }),
  );
  router.post(
    '/reminders/:id/open',
    route(async (req, res) => {
      const { clan } = await reminderAccess(req);
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) throw fail(400, 'Recordatorio inválido.');
      res.json(await reminderEngine.link(clan.tag, id));
    }),
  );
  function requireHistory() {
    if (!historyStore) throw fail(503, 'El historial no está disponible.');
  }
  router.get(
    '/history',
    route(async (req, res) => {
      const { clan } = await membership(req);
      requireHistory();
      res.json({
        clan: { tag: clan.tag, name: clan.name },
        ...(await historyStore.query(clan.tag, historyFilters(req.query))),
      });
    }),
  );
  const historySyncLimit = rateLimit({
    windowMs: 60000,
    limit: 6,
    legacyHeaders: false,
    message: { error: 'Esperá un momento antes de sincronizar nuevamente.' },
  });
  router.post(
    '/history/sync',
    historySyncLimit,
    route(async (req, res) => {
      const { clan } = await admin(req);
      requireHistory();
      if (!historyCollector) throw fail(503, 'La sincronización no está disponible.');
      res.json(await historyCollector.sync(clan.tag, { force: true }));
    }),
  );
  router.get(
    '/history/members/:tag',
    route(async (req, res) => {
      const { clan } = await membership(req);
      requireHistory();
      const tag = req.params.tag.toUpperCase();
      if (!/^#[0289PYLQGRJCUV]{3,15}$/.test(tag)) throw fail(400, 'Tag del miembro inválido.');
      res.json({ tag, wars: await historyStore.timeline(clan.tag, tag, historyFilters(req.query)) });
    }),
  );
  router.get(
    '/history/:id',
    route(async (req, res) => {
      const { clan } = await membership(req);
      requireHistory();
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id < 1) throw fail(400, 'Guerra inválida.');
      const result = await historyStore.detail(clan.tag, id);
      if (!result) throw fail(404, 'La guerra no está en el historial de tu clan.');
      res.json(result);
    }),
  );
  router.get(
    '/clan',
    route(async (req, res) => {
      const { clan } = await admin(req);
      res.json({
        clan: { tag: clan.tag, name: clan.name },
        note: (await db.one('SELECT note FROM settings WHERE clan=?', clan.tag))?.note ?? '',
      });
    }),
  );
  router.put(
    '/clan',
    route(async (req, res) => {
      const { clan } = await admin(req);
      if (req.body?.clanTag && req.body.clanTag !== clan.tag)
        throw fail(409, 'Cambiaste de clan. Volvé a abrir la administración.');
      if (typeof req.body?.note !== 'string' || req.body.note.length > 2000)
        throw fail(400, 'La nota debe tener hasta 2000 caracteres.');
      await db.run(
        'INSERT INTO settings(clan,note) VALUES(?,?) ON DUPLICATE KEY UPDATE note=VALUES(note)',
        clan.tag,
        req.body.note,
      );
      res.json({ ok: true });
    }),
  );
  router.use((err, req, res, next) => {
    const error =
      err.type === 'entity.parse.failed'
        ? 'JSON inválido.'
        : err.status === 413
          ? 'Archivo demasiado grande.'
          : err.status
            ? err.message
            : 'No se pudo completar la solicitud.';
    res.status(err.status ?? 500).json({ error });
  });
  return { router, db, refreshRoster, village };
}
