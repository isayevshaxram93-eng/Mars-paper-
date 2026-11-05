import { Inject, Injectable } from '@nestjs/common';
import type { HealthReport } from '@mars/shared';
import type { Pool } from 'pg';
import { PG_POOL } from '../db/db.tokens';
import { APP_VERSION } from '../version';

@Injectable()
export class HealthService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async check(): Promise<HealthReport> {
    const started = performance.now();
    try {
      const { rows } = await this.pool.query<{ version: string; migrations: string }>(
        `select current_setting('server_version') as version,
                (select count(*) from drizzle.__drizzle_migrations)::text as migrations`,
      );
      const row = rows[0];
      return {
        status: 'ok',
        version: APP_VERSION,
        time: new Date().toISOString(),
        database: {
          ok: true,
          serverVersion: row?.version,
          migrationsApplied: Number(row?.migrations ?? 0),
          latencyMs: Math.round(performance.now() - started),
        },
      };
    } catch (err) {
      return {
        status: 'degraded',
        version: APP_VERSION,
        time: new Date().toISOString(),
        database: { ok: false, error: err instanceof Error ? err.message : String(err) },
      };
    }
  }
}
