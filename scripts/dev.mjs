// Запуск программы для разработки: база + сервер + интерфейс.
// Остановка — Ctrl+C (сервер и интерфейс останавливаются вместе).
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, npmCmd, readEnv, startDb } from './lib.mjs';

const env = readEnv();
console.log(startDb() ? `База запущена (порт ${env.PG_PORT}).` : 'База работает.');

const procs = [
  ['сервер', ['run', 'dev', '-w', '@mars/server']],
  ['интерфейс', ['run', 'dev', '-w', '@mars/web']],
].map(([name, args]) => {
  const p = spawn([npmCmd(), ...args].join(' '), { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], shell: true, windowsHide: true });
  const tag = `[${name}] `;
  const pipe = (stream, out) =>
    stream.on('data', (d) => out.write(String(d).replace(/^(?=.)/gm, tag)));
  pipe(p.stdout, process.stdout);
  pipe(p.stderr, process.stderr);
  p.on('exit', (code) => {
    console.log(`${tag}остановлен (${code ?? 'сигнал'})`);
    shutdown();
  });
  return p;
});

console.log('Интерфейс: http://127.0.0.1:5173   Сервер: http://127.0.0.1:3000/api/health');

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const p of procs) {
    if (p.exitCode !== null) continue;
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
    else p.kill('SIGTERM');
  }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
