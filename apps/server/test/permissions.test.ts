import { ROLES, type Role } from '@mars/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  PASSWORD,
  clearAttempts,
  createTestApp,
  createUser,
  ensureOwner,
  loginAs,
  uniqueLogin,
  type Agent,
  type CreatedUser,
  type TestApp,
} from './helpers';

/**
 * Права каждой из 7 ролей проверяются через настоящие запросы к серверу:
 * так проверяется не интерфейс, а то, что сервер сам не выполнит запрещённое действие.
 * Ожидания — по таблице раздела 8 ТЗ 1.1:
 *   «Сотрудники, сброс пароля» — владелец и главный менеджер (уполномоченный, В-22);
 *   «Журнал, копии» — только владелец.
 */
type Who = Role | 'chief_manager_not_authorized';
const EXPECT: Record<Who, { staff: boolean; journal: boolean }> = {
  owner: { staff: true, journal: true },
  chief_manager: { staff: true, journal: false },
  chief_manager_not_authorized: { staff: false, journal: false },
  manager: { staff: false, journal: false },
  cashier: { staff: false, journal: false },
  accountant: { staff: false, journal: false },
  warehouse: { staff: false, journal: false },
  cutter: { staff: false, journal: false },
};

describe('права каждой роли на сервере (ТЗ 1.1, раздел 8)', () => {
  let t: TestApp;
  const agents = {} as Record<Who, Agent>;
  const users = {} as Record<Who, CreatedUser>;
  let victim: CreatedUser;
  let owner: CreatedUser;

  beforeAll(async () => {
    t = await createTestApp();
    await clearAttempts(t.pool);
    owner = await ensureOwner(t.pool);
    users.owner = owner;
    agents.owner = await loginAs(t.app, owner.login, owner.password);
    for (const role of ROLES.filter((r) => r !== 'owner')) {
      users[role] = await createUser(t.pool, role, { staffAdmin: role === 'chief_manager' });
      agents[role] = await loginAs(t.app, users[role].login, PASSWORD);
    }
    users.chief_manager_not_authorized = await createUser(t.pool, 'chief_manager', { staffAdmin: false });
    agents.chief_manager_not_authorized = await loginAs(t.app, users.chief_manager_not_authorized.login, PASSWORD);
    victim = await createUser(t.pool, 'manager');
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
  });

  const whos = Object.keys(EXPECT) as Who[];

  it.each(whos)('%s: видит свой профиль', async (who) => {
    const res = await agents[who].get('/api/auth/me').expect(200);
    expect(res.body.id).toBe(users[who].id);
  });

  it.each(whos)('%s: список сотрудников', async (who) => {
    const res = await agents[who].get('/api/staff');
    expect(res.status).toBe(EXPECT[who].staff ? 200 : 403);
    if (!EXPECT[who].staff) {
      expect(res.body.code).toBe('FORBIDDEN');
    } else {
      // В списке нет отпечатков паролей
      expect(JSON.stringify(res.body)).not.toMatch(/scrypt|password_hash|passwordHash/);
    }
  });

  it.each(whos)('%s: создание сотрудника', async (who) => {
    const res = await agents[who].post('/api/staff').send({
      login: uniqueLogin('new'),
      fullName: 'Новый Тестовый',
      role: 'cashier',
      confirmPassword: users[who].password,
    });
    expect(res.status).toBe(EXPECT[who].staff ? 201 : 403);
  });

  it.each(whos)('%s: сброс пароля другому сотруднику', async (who) => {
    const res = await agents[who]
      .post(`/api/staff/${victim.id}/reset-password`)
      .send({ confirmPassword: users[who].password });
    expect(res.status).toBe(EXPECT[who].staff ? 200 : 403);
  });

  it.each(whos)('%s: блокировка сотрудника', async (who) => {
    const target = await createUser(t.pool, 'cutter');
    const res = await agents[who]
      .post(`/api/staff/${target.id}/status`)
      .send({ blocked: true, confirmPassword: users[who].password });
    expect(res.status).toBe(EXPECT[who].staff ? 200 : 403);
    const { rows } = await t.pool.query('select status from users where id = $1', [target.id]);
    expect(rows[0].status).toBe(EXPECT[who].staff ? 'blocked' : 'active');
  });

  it.each(whos)('%s: журнал действий', async (who) => {
    const res = await agents[who].get('/api/audit');
    expect(res.status).toBe(EXPECT[who].journal ? 200 : 403);
  });

  it('отказ в правах не зависит от того, что показывает интерфейс: прямой запрос тоже запрещён', async () => {
    const res = await agents.manager.patch(`/api/staff/${victim.id}`).send({ role: 'chief_manager', confirmPassword: PASSWORD });
    expect(res.status).toBe(403);
    const { rows } = await t.pool.query('select role from users where id = $1', [victim.id]);
    expect(rows[0].role).toBe('manager');
  });

  it('новая роль действует сразу, без повторного входа', async () => {
    const gm = await createUser(t.pool, 'chief_manager', { staffAdmin: true });
    const a = await loginAs(t.app, gm.login, PASSWORD);
    await a.get('/api/staff').expect(200);
    await agents.owner.patch(`/api/staff/${gm.id}`).send({ role: 'manager', confirmPassword: owner.password }).expect(200);
    await a.get('/api/staff').expect(403);
  });
});
