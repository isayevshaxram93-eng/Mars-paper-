import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Role } from '@mars/shared';
import type { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.factory';
import { hashPassword } from '../src/auth/password';
import { PG_POOL } from '../src/db/db.tokens';

/** Только вымышленные тестовые учётные записи. */
export const OWNER_LOGIN = 'test.owner';
export const OWNER_PASSWORD = 'Owner-test-pass-2026';
export const PASSWORD = 'Staff-test-pass-2026';

export interface TestApp {
  app: INestApplication;
  pool: Pool;
  close: () => Promise<void>;
}

export async function createTestApp(): Promise<TestApp> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = configureApp(moduleRef.createNestApplication({ logger: process.env.TEST_LOG ? ['error'] : false }));
  await app.init();
  return { app, pool: app.get<Pool>(PG_POOL), close: () => app.close() };
}

export function uniqueLogin(prefix: string): string {
  return `${prefix}.${randomBytes(3).toString('hex')}`;
}

export interface CreatedUser {
  id: string;
  login: string;
  password: string;
  role: Role;
}

/** Прямая запись тестового сотрудника в тестовую базу (минуя интерфейс). */
export async function createUser(
  pool: Pool,
  role: Role,
  opts: { login?: string; password?: string; staffAdmin?: boolean; mustChange?: boolean; status?: 'active' | 'blocked' } = {},
): Promise<CreatedUser> {
  const login = opts.login ?? uniqueLogin(role.replace('_', ''));
  const password = opts.password ?? PASSWORD;
  const hash = await hashPassword(password, Number(process.env.PASSWORD_SCRYPT_LOG_N ?? 12));
  const { rows } = await pool.query<{ id: string }>(
    `insert into users (login, full_name, role, staff_admin, password_hash, must_change_password, status)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [login, `Тест ${role}`, role, opts.staffAdmin ?? false, hash, opts.mustChange ?? false, opts.status ?? 'active'],
  );
  return { id: rows[0]!.id, login, password, role };
}

/** Единственный владелец тестовой базы (создаётся при первом обращении). */
export async function ensureOwner(pool: Pool): Promise<CreatedUser> {
  const { rows } = await pool.query<{ id: string }>(`select id from users where role = 'owner'`);
  if (rows[0]) {
    // Пароль и состояние владельца возвращаются к исходным — тесты не зависят друг от друга.
    const hash = await hashPassword(OWNER_PASSWORD, Number(process.env.PASSWORD_SCRYPT_LOG_N ?? 12));
    await pool.query(
      `update users set password_hash = $2, must_change_password = false, status = 'active',
              failed_attempts = 0, locked_until = null where id = $1`,
      [rows[0].id, hash],
    );
    return { id: rows[0].id, login: OWNER_LOGIN, password: OWNER_PASSWORD, role: 'owner' };
  }
  return createUser(pool, 'owner', { login: OWNER_LOGIN, password: OWNER_PASSWORD });
}

export type Agent = ReturnType<typeof request.agent>;

/** Агент с cookie сеанса. Изменяющие запросы несут заголовок программы. */
export function agent(app: INestApplication): Agent {
  return request.agent(app.getHttpServer()).set('X-Mars-Request', '1');
}

export async function loginAs(app: INestApplication, login: string, password: string): Promise<Agent> {
  const a = agent(app);
  const res = await a.post('/api/auth/login').send({ login, password });
  if (res.status !== 200) throw new Error(`Вход ${login} не удался: ${res.status} ${JSON.stringify(res.body)}`);
  return a;
}

export async function clearAttempts(pool: Pool): Promise<void> {
  await pool.query('delete from login_attempts');
}

export async function auditActions(pool: Pool, objectId: string): Promise<string[]> {
  const { rows } = await pool.query<{ action: string }>(
    'select action from audit_log where object_id = $1 order by id',
    [objectId],
  );
  return rows.map((r) => r.action);
}
