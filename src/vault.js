import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const localFile = new URL('../.env.security.local', import.meta.url);
export async function loadVault(database, env = process.env) {
  let value = env.DATA_ENCRYPTION_KEY;
  if (!value && env.NODE_ENV !== 'production' && !env.RAILWAY_ENVIRONMENT_ID &&
      ['localhost','127.0.0.1','[::1]'].includes(new URL(database).hostname)) {
    // Sólo para MySQL local. Guardar la clave separada de los datos y nunca reemplazarla.
    try {
      await writeFile(localFile, 'DATA_ENCRYPTION_KEY=' + randomBytes(32).toString('base64') + '\n',
        { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    value = (await readFile(localFile, 'utf8')).trim().replace(/^DATA_ENCRYPTION_KEY=/, '');
  }
  return createVault(value);
}

export function createVault(value) {
  const key = Buffer.from(value || '', 'base64');
  if (key.length !== 32 || key.toString('base64') !== value)
    throw Error('Configurá DATA_ENCRYPTION_KEY con 32 bytes aleatorios en Base64.');
  function seal(context, text) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(context));
    const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return 'v1.' + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
  }
  function open(context, text) {
    try {
      if (!text.startsWith('v1.')) throw Error();
      const bytes = Buffer.from(text.slice(3), 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 });
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      throw Error('No se pudo descifrar el registro. Revisá la clave original de DATA_ENCRYPTION_KEY.');
    }
  }
  return { seal, open };
}

export const phoneContext = (clan, member) => 'phone/' + clan + '/' + member;
export const discordContext = clan => 'discord/' + clan;

export async function protectStoredData(db, vault) {
  await db.transaction(async tx => {
    await tx.run('INSERT INTO security_key_check VALUES(1,?) ON DUPLICATE KEY UPDATE id=id', vault.seal('check', 'dark-of-clans'));
    const { probe } = await tx.one('SELECT probe FROM security_key_check WHERE id=1 FOR UPDATE');
    if (vault.open('check', probe) !== 'dark-of-clans') throw Error('Clave incorrecta.');
    // Sin ALTER ni reemplazos. Ante cualquier conflicto se revierte la migración completa.
    for (const row of await tx.all('SELECT * FROM reminder_contacts FOR UPDATE')) {
      const { clan_tag, member_tag, phone, updated_at } = row;
      const context = phoneContext(clan_tag, member_tag);
      await tx.run('INSERT INTO protected_contacts VALUES(?,?,?,?)',
        clan_tag, member_tag, vault.seal(context, phone), updated_at);
      const saved = await tx.one('SELECT * FROM protected_contacts WHERE clan_tag=? AND member_tag=?', clan_tag, member_tag);
      if (vault.open(context, saved.phone) !== phone || saved.updated_at !== updated_at)
        throw Error('No se pudo verificar el contacto. Migración revertida.');
      await tx.run('DELETE FROM reminder_contacts WHERE clan_tag=? AND member_tag=?', clan_tag, member_tag);
    }
    for (const row of await tx.all('SELECT * FROM discord_channels FOR UPDATE')) {
      const { clan_tag, webhook, channel_id, automatic } = row;
      const context = discordContext(clan_tag);
      await tx.run('INSERT INTO protected_channels VALUES(?,?,?,?)',
        clan_tag, vault.seal(context, webhook), channel_id, automatic);
      const saved = await tx.one('SELECT * FROM protected_channels WHERE clan_tag=?', clan_tag);
      if (vault.open(context, saved.webhook) !== webhook || saved.channel_id !== channel_id || saved.automatic !== automatic)
        throw Error('No se pudo verificar el canal. Migración revertida.');
      await tx.run('DELETE FROM discord_channels WHERE clan_tag=?', clan_tag);
    }
  });
  db.vault = vault;
}
