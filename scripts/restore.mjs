// Восстановление из резервной копии.
// npm run restore -- <файл.dump>                    — в НОВУЮ базу рядом с рабочей (безопасно, рабочая не меняется)
// npm run restore -- <файл.dump> --into <имя>       — в новую базу с указанным именем
// npm run restore -- <файл.dump> --replace --yes    — заменить рабочую базу; перед этим делается копия текущей
import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { backup, sha256 } from './backup.mjs';
import { adminPgEnv, pgBin, psql, readEnv, run, stamp } from './lib.mjs';

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

export async function verifyChecksum(file) {
  const sumFile = `${file}.sha256`;
  if (!existsSync(sumFile)) return false;
  const expected = readFileSync(sumFile, 'utf8').trim().split(/\s+/)[0];
  const actual = await sha256(file);
  if (expected !== actual) throw new Error('Контрольная сумма не совпадает: файл копии повреждён.');
  return true;
}

export async function restoreInto(file, target, { env = readEnv() } = {}) {
  if (!/^[a-z0-9_]+$/.test(target)) throw new Error(`Недопустимое имя базы: ${target}`);
  const exists = psql(env, 'postgres', `select 1 from pg_database where datname = ${q(target)}`);
  if (exists) throw new Error(`База ${target} уже существует — восстановление в неё не выполняется.`);
  run(pgBin('createdb'), ['-O', env.DB_APP_USER, '-T', 'template0', target], { env: adminPgEnv(env), capture: true });
  try {
    run(
      pgBin('pg_restore'),
      ['--no-owner', '--role', env.DB_APP_USER, '--exit-on-error', '--single-transaction', '-d', target, file],
      { env: adminPgEnv(env), capture: true },
    );
  } catch (err) {
    run(pgBin('dropdb'), ['--if-exists', target], { env: adminPgEnv(env), capture: true, allowFail: true });
    throw err;
  }
  psql(env, target, `revoke all on database ${target} from public`);
}

async function main() {
  const args = process.argv.slice(2);
  const fileArg = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--into');
  if (!fileArg) throw new Error('Укажите файл копии: npm run restore -- <файл.dump>');
  const file = resolve(fileArg);
  if (!existsSync(file)) throw new Error(`Файл не найден: ${file}`);
  const env = readEnv();

  console.log((await verifyChecksum(file)) ? 'Контрольная сумма совпадает.' : 'Файла контрольной суммы нет — проверка пропущена.');

  if (args.includes('--replace')) {
    if (!args.includes('--yes')) throw new Error('Замена рабочей базы требует флага --yes.');
    const safety = await backup({ db: env.DB_NAME });
    console.log(`Копия текущей рабочей базы перед заменой: ${safety.file}`);
    const temp = `${env.DB_NAME}_incoming_${stamp().replace(/-/g, '')}`;
    await restoreInto(file, temp, { env });
    // Переключение: старая база переименовывается, новая занимает её имя.
    const old = `${env.DB_NAME}_replaced_${stamp().replace(/-/g, '')}`;
    psql(env, 'postgres', `select pg_terminate_backend(pid) from pg_stat_activity where datname = ${q(env.DB_NAME)} and pid <> pg_backend_pid()`);
    psql(env, 'postgres', `alter database ${env.DB_NAME} rename to ${old}`);
    psql(env, 'postgres', `alter database ${temp} rename to ${env.DB_NAME}`);
    console.log(`Рабочая база заменена копией ${basename(file)}. Прежняя база сохранена как ${old}.`);
    return;
  }

  const i = args.indexOf('--into');
  const target = i >= 0 ? args[i + 1] : `${env.DB_NAME}_restored_${stamp().replace(/-/g, '')}`;
  await restoreInto(file, target, { env });
  console.log(`Копия восстановлена в новую базу «${target}». Рабочая база не изменялась.`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`Восстановление не выполнено: ${err.message}`);
    process.exit(1);
  });
}
