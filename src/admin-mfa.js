import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { Secret, TOTP } from 'otpauth';

const digest = text => createHash('sha256').update(text).digest('hex');
const emailProof = (key, code) => createHmac('sha256', key).update(code).digest('hex');
const equal = (a, b) => timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const lifetime = 10 * 60000;
const invalid = { error: 'Código inválido o vencido. Probá con un código nuevo.' };
const expired = { error: 'Verificación vencida. Volvé a iniciar sesión.', expired: true };
const authenticator = (email, secret) => new TOTP({
  issuer: 'Dark of Clans', label: email, algorithm: 'SHA1', digits: 6, period: 30, secret,
});

export function createAdminMfa({ db, now = Date.now, startSession }) {
  async function begin(tx, user, enrolled) {
    const challenge = randomBytes(32).toString('hex');
    const code = enrolled ? null : String(randomInt(10000000, 100000000));
    await tx.run('DELETE FROM admin_challenges WHERE expires<=?', now());
    await tx.run(
      'INSERT INTO admin_challenges(token,user,expires,email_hash) VALUES(?,?,?,?)',
      digest(challenge), user.id, now() + lifetime, code && emailProof(challenge, code),
    );
    return { code, mfa: { challenge, step: enrolled ? 'verify' : 'email' } };
  }

  async function setup(tx, user, token) {
    const secret = new Secret({ size: 20 }).base32;
    const codes = Array.from({ length: 8 }, () => randomBytes(10).toString('hex'));
    await tx.run(
      'UPDATE admin_challenges SET email_hash=NULL,pending_secret=?,recovery=? WHERE token=?',
      db.vault.seal('setup/' + token, secret), JSON.stringify(codes.map(digest)), token,
    );
    return { setup: { secret, codes, uri: authenticator(user.email, secret).toString() } };
  }

  async function complete(res, input, eligible) {
    const { challenge, code } = input ?? {};
    if (typeof challenge !== 'string' || !/^[a-f0-9]{64}$/.test(challenge)) return expired;
    if (typeof code !== 'string' || code.length > 32) return invalid;
    const token = digest(challenge);
    const ref = await db.one('SELECT user FROM admin_challenges WHERE token=?', token);
    if (!ref) return expired;
    return db.transaction(async tx => {
      // El bloqueo del usuario también serializa restablecimientos y dos desafíos simultáneos.
      const user = await tx.one('SELECT * FROM users WHERE id=? FOR UPDATE', ref.user);
      const row = await tx.one('SELECT * FROM admin_challenges WHERE token=? FOR UPDATE', token);
      if (!user || !row || row.expires <= now() || row.attempts >= 5) return expired;
      const active = await tx.one('SELECT * FROM admin_mfa WHERE user=? FOR UPDATE', user.id);
      if (!active && !eligible(user)) return expired;
      await tx.run('UPDATE admin_challenges SET attempts=attempts+1 WHERE token=?', token);
      // Devolver los rechazos sin lanzar excepciones para confirmar el contador en MySQL.
      if (row.email_hash) {
        if (active || !equal(row.email_hash, emailProof(challenge, code))) return invalid;
        return setup(tx, user, token);
      }
      if (!row.pending_secret && active && /^[a-f0-9]{20}$/i.test(code)) {
        const hashes = JSON.parse(active.recovery);
        const remaining = hashes.filter(value => !equal(value, digest(code.toLowerCase())));
        if (remaining.length === hashes.length) return invalid;
        // El factor anterior sigue funcionando hasta que se confirme el reemplazo.
        await tx.run('UPDATE admin_mfa SET recovery=? WHERE user=?', JSON.stringify(remaining), user.id);
        return setup(tx, user, token);
      }
      if (!/^\d{6}$/.test(code) || (!row.pending_secret && !active)) return invalid;
      const context = 'totp/' + user.id;
      const secret = row.pending_secret ? db.vault.open('setup/' + token, row.pending_secret)
        : db.vault.open(context, active.secret);
      const timestamp = now();
      const delta = authenticator(user.email, secret).validate({ token: code, timestamp, window: 1 });
      if (delta === null) return invalid;
      const step = Math.floor(timestamp / 30000) + delta;
      if (row.pending_secret) {
        await tx.run(
          'INSERT INTO admin_mfa(user,secret,last_step,recovery) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE secret=VALUES(secret), last_step=VALUES(last_step), recovery=VALUES(recovery)',
          user.id, db.vault.seal(context, secret), step, row.recovery,
        );
        await tx.run('DELETE FROM sessions WHERE user=?', user.id);
      } else {
        if (step <= active.last_step) return invalid;
        await tx.run('UPDATE admin_mfa SET last_step=? WHERE user=?', step, user.id);
      }
      await tx.run('DELETE FROM admin_challenges WHERE user=?', user.id);
      await startSession(res, user.id, tx, true);
      return { user, enrolled: !!row.pending_secret };
    });
  }
  return { begin, complete };
}
