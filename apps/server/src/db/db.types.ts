import type { Database } from './client';

/** Транзакция Drizzle. */
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
/** Где выполнить запрос: в общей базе или внутри транзакции. */
export type Executor = Database | Tx;
