import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
export async function snapshot(source = 'data') {
  const dir = resolve(source, 'backups', new Date().toISOString().replace(/[:.]/g, '-'));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of ['auth.sqlite', 'history.sqlite']) {
    const sourceDb = new DatabaseSync(join(source, name), { readOnly: true });
    try {
      sourceDb.prepare('VACUUM INTO ?').run(join(dir, name));
    } finally {
      sourceDb.close();
    }
    const copy = new DatabaseSync(join(dir, name), { readOnly: true });
    try {
      if (
        copy.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
        copy.prepare('PRAGMA foreign_key_check').all().length
      )
        throw Error('Validación fallida de ' + name);
    } finally {
      copy.close();
    }
  }
  return dir;
}
