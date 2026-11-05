import { loadEnv } from '../src/config/env';
import { runMigrations } from '../src/db/migrate';

/** Перед тестами приводит тестовую базу к актуальной схеме. */
export default async function setup(): Promise<void> {
  const env = loadEnv({ ...process.env, NODE_ENV: 'test' });
  if (!env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL не задан. Запустите «npm run setup».');
  await runMigrations(env.TEST_DATABASE_URL);
}
