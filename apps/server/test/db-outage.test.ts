import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.factory';
import { createPool } from '../src/db/client';
import { PG_POOL } from '../src/db/db.tokens';
import { loadEnv } from '../src/config/env';

describe('база данных недоступна', () => {
  let app: INestApplication;

  beforeAll(async () => {
    // Порт 1 заведомо закрыт: так выглядит остановленная база.
    const deadPool = createPool('postgres://nobody:none@127.0.0.1:1/none', 1);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PG_POOL)
      .useValue(deadPool)
      .compile();
    app = configureApp(moduleRef.createNestApplication());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('сервер продолжает отвечать и честно сообщает, что базы нет (503)', async () => {
    const res = await request(app.getHttpServer()).get('/api/health').expect(503);
    expect(res.body.status).toBe('degraded');
    expect(res.body.database.ok).toBe(false);
  });
});

describe('обрыв соединения с базой', () => {
  it('не останавливает сервер', async () => {
    const env = loadEnv();
    const pool = createPool(env.TEST_DATABASE_URL!, 1);
    const client = await pool.connect();
    client.release();
    // Так pg сообщает об обрыве простаивающего соединения (например, база остановлена).
    expect(() => pool.emit('error', new Error('terminating connection due to administrator command'))).not.toThrow();
    const { rows } = await pool.query<{ ok: number }>('select 1 as ok');
    expect(rows[0]?.ok).toBe(1);
    await pool.end();
  });
});
