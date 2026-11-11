import { resolve } from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { loadEnv } from '../config/env';
import { createDb, createPool } from './client';
import { repriceLegacyOrders } from './reprice';

/**
 * Применяет миграции базы данных по порядку. Миграции выполняются
 * в транзакции: при ошибке база остаётся в прежнем состоянии.
 * Использование: npm run db:migrate            — рабочая база разработки
 *                npm run db:migrate -- --test  — тестовая база
 */
export async function runMigrations(connectionString: string): Promise<void> {
  const pool = createPool(connectionString, 1);
  try {
    const db = createDb(pool);
    await migrate(db, { migrationsFolder: resolve(__dirname, '../../drizzle') });
    // Данные после миграций: однократный пересчёт заказов прежнего правила (ВР-16). Повторно ничего не делает.
    const r = await repriceLegacyOrders(db);
    if (r.repriced) console.log(`Пересчитано заказов по новому правилу: ${r.repriced}`);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  const env = loadEnv();
  const test = process.argv.includes('--test');
  const url = test ? env.TEST_DATABASE_URL : env.DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL не задан в .env');
  runMigrations(url)
    .then(() => console.log(`Миграции применены (${test ? 'тестовая' : 'рабочая'} база).`))
    .catch((err: unknown) => {
      console.error('Ошибка миграции:', err);
      process.exit(1);
    });
}
