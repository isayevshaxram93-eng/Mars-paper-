// Резервная копия базы данных (№40).
// npm run backup                 — копия рабочей базы
// npm run backup -- --db <имя>   — копия другой базы
// Копия пишется во временный файл и переименовывается только после проверки,
// поэтому оборванная копия никогда не выглядит как готовая.
import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, adminPgEnv, pgBin, readEnv, run, stamp } from './lib.mjs';

export function sha256(file) {
  return new Promise((ok, fail) => {
    const h = createHash('sha256');
    createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('end', () => ok(h.digest('hex')))
      .on('error', fail);
  });
}

export async function backup({ db, dir, keep } = {}) {
  const env = readEnv();
  const database = db ?? env.DB_NAME;
  const rawDir = dir ?? env.BACKUP_DIR ?? '.data/backups';
  const outDir = isAbsolute(rawDir) ? rawDir : resolve(ROOT, rawDir);
  // Политика хранения (Шаг 9): без заданного правила старые копии не удаляются.
  const keepN = keep === undefined || keep === null ? 0 : Number(keep);
  mkdirSync(outDir, { recursive: true });

  // Миллисекунды в имени: две копии в одну секунду (автоматическая и ручная) не перезапишут друг друга.
  const name = `${database}_${stamp()}-${String(Date.now() % 1000).padStart(3, '0')}.dump`;
  const final = join(outDir, name);
  const tmp = `${final}.part`;
  try {
    // Формат custom: сжатый, восстанавливается выборочно и в другую базу.
    run(pgBin('pg_dump'), ['-Fc', '-Z', '6', '--no-owner', '--no-privileges', '-f', tmp, '-d', database], {
      env: adminPgEnv(env),
      capture: true,
    });
    // Проверка: копия читается и содержит оглавление.
    const list = run(pgBin('pg_restore'), ['--list', tmp], { capture: true }).stdout;
    if (!/TABLE DATA/.test(list) && !/TABLE /.test(list)) throw new Error('Копия не содержит таблиц');
    renameSync(tmp, final);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  const hash = await sha256(final);
  writeFileSync(`${final}.sha256`, `${hash}  ${name}\n`);

  // Храним только последние keepN копий этой базы — только если правило задано (keepN > 0).
  const mine = (keepN > 0 ? readdirSync(outDir) : [])
    .filter((f) => f.startsWith(`${database}_`) && f.endsWith('.dump'))
    .sort()
    .reverse();
  for (const old of mine.slice(keepN)) {
    rmSync(join(outDir, old), { force: true });
    rmSync(join(outDir, `${old}.sha256`), { force: true });
  }

  return { file: final, bytes: statSync(final).size, sha256: hash, database };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const json = process.argv.includes('--json');
  backup({ db: arg('--db'), dir: arg('--dir'), keep: arg('--keep') })
    .then((r) => console.log(json ? JSON.stringify(r) : `Копия создана: ${r.file} (${(r.bytes / 1024).toFixed(1)} КБ)\nSHA-256: ${r.sha256}`))
    .catch((err) => {
      console.error(`Копия НЕ создана: ${err.message}`);
      process.exit(1);
    });
}
