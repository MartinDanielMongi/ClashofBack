import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

function usesLocalDatabase(value, database) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'mysql:' && url.hostname === '127.0.0.1' &&
    url.port === '3317' && url.pathname === '/' + database;
}

// El aprovisionamiento inicial sigue siendo manual. Solo arrancamos la
// instancia ya preparada por db:local, que comprueba ambas conexiones.
if (
  process.platform === 'win32' &&
  process.env.NODE_ENV !== 'production' &&
  !process.env.RAILWAY_ENVIRONMENT_ID &&
  usesLocalDatabase(process.env.DATABASE_URL, 'darkofclans') &&
  usesLocalDatabase(process.env.TEST_DATABASE_URL, 'darkofclanstest') &&
  existsSync('data/mysql-local/ready') &&
  existsSync('data/mysql-local/db') &&
  !existsSync('data/mysql-local/bootstrap.sql')
) {
  execFileSync('powershell.exe', ['-NoProfile', '-File', 'scripts/local-mysql.ps1'], {
    stdio: 'inherit',
    windowsHide: true,
  });
}
