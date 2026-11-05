import { Logger } from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, types } from 'pg';
import * as schema from './schema';

// Точные числа (numeric: вес, деньги) приходят строкой и не превращаются
// в число с плавающей точкой — так не теряются тийины и граммы.
types.setTypeParser(types.builtins.NUMERIC, (v) => v);
// bigint тоже строкой, чтобы не терять точность.
types.setTypeParser(types.builtins.INT8, (v) => v);

export type Database = NodePgDatabase<typeof schema>;

const logger = new Logger('Database');

export function createPool(connectionString: string, max = 10): Pool {
  const pool = new Pool({
    connectionString,
    max,
    application_name: 'mars-paper',
    // Если база недоступна, запрос получает ошибку через 5 секунд, а не висит.
    connectionTimeoutMillis: 5_000,
    // Одна зависшая операция не должна держать блокировку бесконечно.
    statement_timeout: 30_000,
    idle_in_transaction_session_timeout: 60_000,
  });
  // Обрыв простаивающего соединения (перезапуск или остановка базы) не должен
  // останавливать сервер: соединение выбрасывается, следующий запрос откроет новое.
  pool.on('error', (err) => {
    logger.warn(`Соединение с базой прервано: ${err.message}`);
  });
  return pool;
}

export function createDb(pool: Pool): Database {
  return drizzle(pool, { schema });
}
