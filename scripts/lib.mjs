// Общие функции служебных команд (без внешних библиотек).
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = join(ROOT, '.data');
export const PGDATA = join(DATA_DIR, 'pg');
export const PGLOG = join(DATA_DIR, 'pg.log');
export const ENV_FILE = join(ROOT, '.env');
const IS_WIN = process.platform === 'win32';

/** Путь к программе PostgreSQL: переносная копия в .tools или системная. */
export function pgBin(name) {
  const local = join(ROOT, '.tools', 'postgresql', 'bin', IS_WIN ? `${name}.exe` : name);
  return existsSync(local) ? local : name;
}

/** Читает .env (простые строки КЛЮЧ=значение). */
export function readEnv() {
  if (!existsSync(ENV_FILE)) {
    // На сервере (контейнер, deploy/) файла .env нет: настройки приходят из окружения.
    if (process.env.DATABASE_URL && process.env.PG_ADMIN_USER) return { ...process.env };
    throw new Error('Нет файла .env. Сначала выполните «npm run setup».');
  }
  const env = {};
  for (const line of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
  return env;
}

export function randomSecret(bytes = 24) {
  return randomBytes(bytes).toString('hex');
}

/** Окружение для программ PostgreSQL от имени администратора базы. */
export function adminPgEnv(env) {
  return {
    ...process.env,
    // На сервере база — отдельный контейнер (PG_HOST=db); на компьютере разработки — 127.0.0.1.
    PGHOST: env.PG_HOST || '127.0.0.1',
    PGPORT: env.PG_PORT,
    PGUSER: env.PG_ADMIN_USER,
    PGPASSWORD: env.PG_ADMIN_PASSWORD,
    PGCLIENTENCODING: 'UTF8',
    // Сообщения psql на английском: в консоли Windows русский текст приходит в другой кодировке.
    LC_MESSAGES: 'C',
    LC_ALL: 'C',
  };
}

/** Запуск программы; при ошибке — исключение с понятным текстом. */
export function run(cmd, args, { env = process.env, capture = false, allowFail = false, input, shell = false } = {}) {
  // С shell команда передаётся одной строкой: аргументы здесь только внутренние, без ввода пользователя.
  const res = spawnSync(shell ? [cmd, ...args].join(' ') : cmd, shell ? [] : args, {
    env,
    input,
    shell,
    cwd: ROOT,
    encoding: 'utf8',
    stdio: capture || input !== undefined ? ['pipe', 'pipe', 'pipe'] : 'inherit',
    windowsHide: true,
  });
  if (res.error) throw res.error;
  if (res.status !== 0 && !allowFail) {
    const detail = capture ? `\n${res.stderr || res.stdout}` : '';
    throw new Error(`Команда завершилась с ошибкой (${res.status}): ${cmd} ${args.join(' ')}${detail}`);
  }
  return res;
}

/** Выполняет SQL от имени администратора и возвращает строки результата. */
export function psql(env, database, sql) {
  // SQL передаётся через стандартный ввод в UTF-8: в командной строке Windows
  // кириллица и узбекские знаки перекодируются и портятся.
  const res = run(pgBin('psql'), ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-At', '-d', database, '-f', '-'], {
    env: adminPgEnv(env),
    capture: true,
    input: sql,
  });
  return res.stdout.trim();
}

/** Работает ли сервер базы данных. */
export function dbRunning() {
  if (!existsSync(join(PGDATA, 'PG_VERSION'))) return false;
  const res = run(pgBin('pg_ctl'), ['status', '-D', PGDATA], { capture: true, allowFail: true });
  return res.status === 0;
}

export function startDb() {
  if (dbRunning()) return false;
  // Сервер базы продолжает работать после выхода pg_ctl. Поэтому вывод не
  // перехватывается (иначе ожидание закрытия канала длится вечно),
  // сообщения сервера пишутся в журнал .data/pg.log.
  const res = spawnSync(pgBin('pg_ctl'), ['start', '-D', PGDATA, '-l', PGLOG, '-w', '-t', '60'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`База не запустилась, подробности в ${PGLOG}`);
  return true;
}

export function stopDb() {
  if (!dbRunning()) return false;
  run(pgBin('pg_ctl'), ['stop', '-D', PGDATA, '-m', 'fast', '-w'], { capture: true });
  return true;
}

export function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}_${p(date.getHours())}-${p(date.getMinutes())}-${p(date.getSeconds())}`;
}

export function npmCmd() {
  return IS_WIN ? 'npm.cmd' : 'npm';
}
