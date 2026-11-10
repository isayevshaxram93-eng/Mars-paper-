// Первичная настройка рабочего места разработчика. Можно запускать повторно:
// уже сделанные шаги пропускаются, существующие данные не трогаются.
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DATA_DIR,
  ENV_FILE,
  PGDATA,
  ROOT,
  adminPgEnv,
  npmCmd,
  pgBin,
  psql,
  randomSecret,
  readEnv,
  run,
  startDb,
} from './lib.mjs';

const step = (msg) => console.log(`\n▸ ${msg}`);

const major = Number(process.versions.node.split('.')[0]);
if (major !== 24) throw new Error(`Нужен Node.js 24, сейчас ${process.version}.`);

step('Файл настроек .env');
if (existsSync(ENV_FILE)) {
  console.log('  уже есть — оставлен без изменений');
} else {
  const admin = randomSecret();
  const app = randomSecret();
  const port = 5433;
  writeFileSync(
    ENV_FILE,
    [
      '# Настройки разработки Mars Paper. Файл секретный: не передавайте и не публикуйте.',
      'NODE_ENV=development',
      'HOST=127.0.0.1',
      'PORT=3000',
      '',
      '# Локальный PostgreSQL (переносной, слушает только этот компьютер)',
      `PG_PORT=${port}`,
      'PG_ADMIN_USER=mars_admin',
      `PG_ADMIN_PASSWORD=${admin}`,
      'DB_NAME=mars_paper',
      'DB_TEST_NAME=mars_paper_test',
      'DB_APP_USER=mars_app',
      `DB_APP_PASSWORD=${app}`,
      `DATABASE_URL=postgres://mars_app:${app}@127.0.0.1:${port}/mars_paper`,
      `TEST_DATABASE_URL=postgres://mars_app:${app}@127.0.0.1:${port}/mars_paper_test`,
      '',
      '# Резервные копии: папка и как часто (часы). Сколько копий хранить и вторую папку задаёт владелец',
      '# в программе (Управление → Копии); без правила копии не удаляются.',
      'BACKUP_DIR=.data/backups',
      'BACKUP_EVERY_HOURS=6',
      '',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o600 },
  );
  console.log('  создан, пароли сгенерированы случайно');
}
const env = readEnv();

step('База данных PostgreSQL');
mkdirSync(DATA_DIR, { recursive: true });
if (existsSync(join(PGDATA, 'PG_VERSION'))) {
  console.log('  папка базы уже создана');
} else {
  const pwfile = join(DATA_DIR, '.pwfile');
  writeFileSync(pwfile, env.PG_ADMIN_PASSWORD, { mode: 0o600 });
  try {
    run(
      pgBin('initdb'),
      [
        '-D', PGDATA,
        '-U', env.PG_ADMIN_USER,
        `--pwfile=${pwfile}`,
        '--auth=scram-sha-256',
        '--encoding=UTF8',
        '--locale-provider=icu',
        '--icu-locale=und',
        '--locale=C',
        '--data-checksums',
      ],
      { capture: true },
    );
  } finally {
    rmSync(pwfile, { force: true });
  }
  appendFileSync(
    join(PGDATA, 'postgresql.conf'),
    [
      '',
      '# --- Mars Paper (разработка) ---',
      "listen_addresses = 'localhost'",
      `port = ${env.PG_PORT}`,
      "timezone = 'UTC'",
      "log_timezone = 'Asia/Tashkent'",
      "log_line_prefix = '%m [%p] %u@%d '",
      'log_lock_waits = on',
      'deadlock_timeout = 1s',
      '',
    ].join('\n'),
  );
  console.log('  создана (UTF-8, проверка контрольных сумм страниц включена)');
}
console.log(startDb() ? '  запущена' : '  уже работает');

step('Пользователь программы и базы');
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const roleExists = psql(env, 'postgres', `select 1 from pg_roles where rolname = ${q(env.DB_APP_USER)}`);
if (!roleExists) {
  psql(env, 'postgres', `create role ${env.DB_APP_USER} login password ${q(env.DB_APP_PASSWORD)}`);
  console.log(`  создан пользователь ${env.DB_APP_USER} (без прав администратора)`);
}
for (const db of [env.DB_NAME, env.DB_TEST_NAME]) {
  const exists = psql(env, 'postgres', `select 1 from pg_database where datname = ${q(db)}`);
  if (exists) {
    console.log(`  база ${db} уже есть`);
  } else {
    run(pgBin('createdb'), ['-O', env.DB_APP_USER, '-T', 'template0', db], { env: adminPgEnv(env), capture: true });
    psql(env, db, `revoke all on database ${db} from public`);
    console.log(`  создана база ${db}`);
  }
}

step('Миграции базы данных');
run(npmCmd(), ['run', 'migrate', '-w', '@mars/server'], { env: { ...process.env }, shell: true });
run(npmCmd(), ['run', 'migrate', '-w', '@mars/server', '--', '--test'], { env: { ...process.env }, shell: true });

console.log(`\nГотово. Запуск программы: npm run dev  (папка ${ROOT})`);
