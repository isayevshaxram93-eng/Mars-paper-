// Управление локальной базой данных: start | stop | status
import { dbRunning, readEnv, startDb, stopDb } from './lib.mjs';

const cmd = process.argv[2];
const env = readEnv();

switch (cmd) {
  case 'start':
    console.log(startDb() ? `База запущена (порт ${env.PG_PORT}).` : 'База уже работает.');
    break;
  case 'stop':
    console.log(stopDb() ? 'База остановлена.' : 'База уже остановлена.');
    break;
  case 'status':
    console.log(dbRunning() ? `База работает (порт ${env.PG_PORT}).` : 'База остановлена.');
    break;
  default:
    console.error('Использование: node scripts/db.mjs start|stop|status');
    process.exit(2);
}
