import { loadEnv } from '../src/config/env';
import { createPool } from '../src/db/client';
import { runMigrations } from '../src/db/migrate';

/**
 * Перед тестами тестовая база создаётся заново и приводится к актуальной схеме.
 * Очистка схемы целиком нужна потому, что журнал действий нельзя очистить
 * даже в тестах — это запрещено в самой базе (№83).
 * Рабочая база при этом не затрагивается: используется только TEST_DATABASE_URL.
 */
export default async function setup(): Promise<void> {
  const env = loadEnv({ ...process.env, NODE_ENV: 'test' });
  if (!env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL не задан. Запустите «npm run setup».');
  if (!/_test(\?|$)/.test(env.TEST_DATABASE_URL)) throw new Error('Тестовая база должна называться *_test');
  const pool = createPool(env.TEST_DATABASE_URL, 1);
  try {
    await pool.query('drop schema if exists drizzle cascade; drop schema public cascade; create schema public;');
  } finally {
    await pool.end();
  }
  await runMigrations(env.TEST_DATABASE_URL);
}
