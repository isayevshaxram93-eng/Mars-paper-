import { Global, Inject, Module, type OnModuleDestroy } from '@nestjs/common';
import type { Pool } from 'pg';
import { loadEnv } from '../config/env';
import { createDb, createPool } from './client';
import { DB, PG_POOL } from './db.tokens';

@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      useFactory: () => {
        const env = loadEnv();
        const url = env.NODE_ENV === 'test' ? env.TEST_DATABASE_URL : env.DATABASE_URL;
        if (!url) throw new Error('TEST_DATABASE_URL не задан в .env');
        return createPool(url, env.DB_POOL_MAX);
      },
    },
    { provide: DB, inject: [PG_POOL], useFactory: (pool: Pool) => createDb(pool) },
  ],
  exports: [PG_POOL, DB],
})
export class DbModule implements OnModuleDestroy {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
