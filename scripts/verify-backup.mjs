// Проверка возможности восстановления копии (№40, Шаг 9): контрольная сумма → восстановление во
// ВРЕМЕННУЮ отдельную базу → проверка таблиц и миграций → временная база удаляется.
// Рабочая база не затрагивается.
// node scripts/verify-backup.mjs <файл.dump> [--json]
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { adminPgEnv, pgBin, psql, randomSecret, readEnv, run } from './lib.mjs';
import { restoreInto, verifyChecksum } from './restore.mjs';

export async function verifyBackup(file) {
  const env = readEnv();
  if (!existsSync(file)) throw new Error(`Файл не найден: ${file}`);
  const checksum = await verifyChecksum(file);
  if (!checksum) throw new Error('Нет файла контрольной суммы — копию проверить нельзя');
  const target = `mars_verify_${randomSecret(4)}`;
  try {
    await restoreInto(file, target, { env });
    const tables = Number(psql(env, target, `select count(*) from information_schema.tables where table_schema = 'public'`));
    const migrations = Number(psql(env, target, 'select count(*) from drizzle.__drizzle_migrations'));
    const users = Number(psql(env, target, 'select count(*) from users'));
    if (!(tables > 0 && migrations > 0)) throw new Error('В восстановленной базе нет таблиц или журнала миграций');
    return { ok: true, tables, migrations, users };
  } finally {
    run(pgBin('dropdb'), ['--if-exists', target], { env: adminPgEnv(env), capture: true, allowFail: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const json = process.argv.includes('--json');
  verifyBackup(resolve(file ?? ''))
    .then((r) => console.log(json ? JSON.stringify(r) : `Копия восстанавливается: таблиц ${r.tables}, миграций ${r.migrations}.`))
    .catch((err) => {
      console.error(json ? JSON.stringify({ ok: false, error: err.message }) : `Проверка не пройдена: ${err.message}`);
      process.exit(1);
    });
}
