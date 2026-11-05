// Проверка резервного копирования «по-настоящему»: копия → восстановление → сравнение.
// Работает только с тестовой базой; рабочая база не затрагивается.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { backup } from './backup.mjs';
import { DATA_DIR, adminPgEnv, pgBin, psql, randomSecret, readEnv, run } from './lib.mjs';
import { restoreInto } from './restore.mjs';

const env = readEnv();
const source = env.DB_TEST_NAME;
const target = `${source}_restorecheck`;
const dir = join(DATA_DIR, 'backup-check');
const marker = randomSecret(8);
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

const fingerprint = (db) =>
  psql(
    env,
    db,
    `select string_agg(key || '=' || value, ';' order by key) from app_meta;`,
  );

try {
  run(pgBin('dropdb'), ['--if-exists', target], { env: adminPgEnv(env), capture: true });
  psql(
    env,
    source,
    `insert into app_meta(key, value) values ('backup_check', ${q(marker)})
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
  );
  const before = fingerprint(source);
  const migrationsBefore = psql(env, source, 'select count(*) from drizzle.__drizzle_migrations');

  const b = await backup({ db: source, dir, keep: 1 });
  await restoreInto(b.file, target, { env });

  const after = fingerprint(target);
  const migrationsAfter = psql(env, target, 'select count(*) from drizzle.__drizzle_migrations');
  if (before !== after || !after.includes(marker)) throw new Error(`Данные после восстановления отличаются:\n  было: ${before}\n  стало: ${after}`);
  if (migrationsBefore !== migrationsAfter) throw new Error('Список миграций после восстановления отличается');

  console.log(`Проверка копии пройдена: создана (${(b.bytes / 1024).toFixed(1)} КБ), восстановлена, данные совпадают.`);
} finally {
  run(pgBin('dropdb'), ['--if-exists', target], { env: adminPgEnv(env), capture: true, allowFail: true });
  rmSync(dir, { recursive: true, force: true });
}
