import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  PASSWORD,
  agent,
  auditActions,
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

describe('сотрудники: создание, изменение, блокировка, сброс пароля', () => {
  let t: TestApp;
  let owner: CreatedUser;
  let ownerAgent: Agent;
  let gm: CreatedUser;
  let gmAgent: Agent;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
    owner = await ensureOwner(t.pool);
    ownerAgent = await loginAs(t.app, owner.login, owner.password);
    gm = await createUser(t.pool, 'chief_manager', { staffAdmin: true });
    gmAgent = await loginAs(t.app, gm.login, PASSWORD);
  });

  const newMember = (over: Record<string, unknown> = {}) => ({
    login: uniqueLogin('emp'),
    fullName: 'Тестовый Сотрудник',
    phone: '+998 90 000-00-00',
    role: 'manager',
    confirmPassword: owner.password,
    ...over,
  });

  it('владелец создаёт сотрудника: временный пароль один раз, смена при первом входе, запись в журнал', async () => {
    const body = newMember();
    const res = await ownerAgent.post('/api/staff').send(body).expect(201);
    expect(res.body.temporaryPassword).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
    expect(res.body.member).toMatchObject({ login: body.login, role: 'manager', status: 'active', mustChangePassword: true });
    expect(res.headers['cache-control']).toBe('no-store');

    const login = await agent(t.app).post('/api/auth/login').send({ login: body.login, password: res.body.temporaryPassword }).expect(200);
    expect(login.body.mustChangePassword).toBe(true);
    expect(await auditActions(t.pool, res.body.member.id)).toEqual(expect.arrayContaining(['staff.created', 'auth.login']));

    // Временного пароля нет ни в журнале, ни в базе в открытом виде
    const { rows } = await t.pool.query(`select string_agg(row_to_json(a)::text, '') as j from audit_log a`);
    expect(rows[0].j).not.toContain(res.body.temporaryPassword);
    const { rows: u } = await t.pool.query('select password_hash from users where id = $1', [res.body.member.id]);
    expect(u[0].password_hash).not.toContain(res.body.temporaryPassword);
  });

  it('важное действие требует повторного ввода своего пароля (№149)', async () => {
    const body = newMember({ confirmPassword: 'not-my-password' });
    const res = await ownerAgent.post('/api/staff').send(body).expect(403);
    expect(res.body.code).toBe('CONFIRM_FAILED');
    const { rows } = await t.pool.query('select 1 from users where login = $1', [body.login]);
    expect(rows).toHaveLength(0);
  });

  it('5 неверных подтверждений подряд завершают сеанс и закрывают вход', async () => {
    const victimGm = await createUser(t.pool, 'chief_manager', { staffAdmin: true });
    const a = await loginAs(t.app, victimGm.login, PASSWORD);
    for (let i = 0; i < 4; i++) {
      await a.post('/api/staff').send(newMember({ confirmPassword: `guess-${i}` })).expect(403);
    }
    await a.post('/api/staff').send(newMember({ confirmPassword: 'guess-5' })).expect(401);
    await a.get('/api/auth/me').expect(401);
    await agent(t.app).post('/api/auth/login').send({ login: victimGm.login, password: PASSWORD }).expect(429);
  });

  it('проверка полей: логин, ФИО, телефон, роль', async () => {
    for (const bad of [
      { login: 'Ив' },
      { login: 'иван' },
      { login: 'a b c' },
      { fullName: 'И' },
      { phone: 'звоните' },
      { role: 'admin' },
      { role: 'owner' },
    ]) {
      const res = await ownerAgent.post('/api/staff').send(newMember(bad)).expect(400);
      expect(res.body.code).toBe('VALIDATION');
    }
  });

  it('логин не повторяется — даже логин заблокированного (уволенного) сотрудника (№26)', async () => {
    const fired = await createUser(t.pool, 'manager', { status: 'blocked' });
    const res = await ownerAgent.post('/api/staff').send(newMember({ login: fired.login })).expect(409);
    expect(res.body.code).toBe('LOGIN_TAKEN');
    await ownerAgent.post('/api/staff').send(newMember({ login: fired.login.toUpperCase() })).expect(409);
  });

  it('уполномоченный главный менеджер создаёт сотрудников, включая другого главного менеджера (В-22)', async () => {
    for (const role of ['cashier', 'accountant', 'warehouse', 'cutter', 'manager', 'chief_manager']) {
      await gmAgent.post('/api/staff').send(newMember({ role, confirmPassword: PASSWORD })).expect(201);
    }
  });

  it('полномочие управлять сотрудниками выдаёт только владелец', async () => {
    const r1 = await gmAgent
      .post('/api/staff')
      .send(newMember({ role: 'chief_manager', staffAdmin: true, confirmPassword: PASSWORD }))
      .expect(403);
    expect(r1.body.code).toBe('FORBIDDEN');

    const plain = await createUser(t.pool, 'chief_manager');
    const plainAgent = await loginAs(t.app, plain.login, PASSWORD);
    await plainAgent.get('/api/staff').expect(403);
    await gmAgent.patch(`/api/staff/${plain.id}`).send({ staffAdmin: true, confirmPassword: PASSWORD }).expect(403);
    await ownerAgent.patch(`/api/staff/${plain.id}`).send({ staffAdmin: true, confirmPassword: owner.password }).expect(200);
    await plainAgent.get('/api/staff').expect(200);

    // Снять полномочие сменой роли может тоже только владелец
    await gmAgent.patch(`/api/staff/${plain.id}`).send({ role: 'manager', confirmPassword: PASSWORD }).expect(403);
    const res = await ownerAgent.patch(`/api/staff/${plain.id}`).send({ role: 'manager', confirmPassword: owner.password }).expect(200);
    expect(res.body.staffAdmin).toBe(false);
  });

  it('полномочие бывает только у главного менеджера', async () => {
    await ownerAgent.post('/api/staff').send(newMember({ role: 'manager', staffAdmin: true })).expect(400);
  });

  it('главный менеджер не может изменить владельца, заблокировать его или сбросить ему пароль (№148, №150)', async () => {
    await gmAgent.patch(`/api/staff/${owner.id}`).send({ fullName: 'Другое Имя', confirmPassword: PASSWORD }).expect(403);
    await gmAgent.post(`/api/staff/${owner.id}/status`).send({ blocked: true, confirmPassword: PASSWORD }).expect(403);
    await gmAgent.post(`/api/staff/${owner.id}/reset-password`).send({ confirmPassword: PASSWORD }).expect(403);
    await agent(t.app).post('/api/auth/login').send({ login: owner.login, password: owner.password }).expect(200);
  });

  it('свою учётную запись через «Сотрудники» не меняют (защита от случайной самоблокировки)', async () => {
    await gmAgent.post(`/api/staff/${gm.id}/status`).send({ blocked: true, confirmPassword: PASSWORD }).expect(403);
    await ownerAgent.post(`/api/staff/${owner.id}/status`).send({ blocked: true, confirmPassword: owner.password }).expect(403);
    await ownerAgent.patch(`/api/staff/${owner.id}`).send({ role: 'manager', confirmPassword: owner.password }).expect(403);
  });

  it('блокировка сразу закрывает доступ на всех устройствах; разблокировка возвращает вход', async () => {
    const u = await createUser(t.pool, 'cashier');
    const phone = await loginAs(t.app, u.login, PASSWORD);
    await phone.get('/api/auth/me').expect(200);

    const res = await gmAgent
      .post(`/api/staff/${u.id}/status`)
      .send({ blocked: true, reason: 'Уволен', confirmPassword: PASSWORD })
      .expect(200);
    expect(res.body.status).toBe('blocked');
    await phone.get('/api/auth/me').expect(401);
    const denied = await agent(t.app).post('/api/auth/login').send({ login: u.login, password: PASSWORD }).expect(403);
    expect(denied.body.code).toBe('ACCOUNT_BLOCKED');

    await gmAgent.post(`/api/staff/${u.id}/status`).send({ blocked: false, confirmPassword: PASSWORD }).expect(200);
    await agent(t.app).post('/api/auth/login').send({ login: u.login, password: PASSWORD }).expect(200);
    const { rows } = await t.pool.query(
      `select action, reason from audit_log where object_id = $1 and action like 'staff.%' order by id`,
      [u.id],
    );
    expect(rows).toEqual([
      { action: 'staff.blocked', reason: 'Уволен' },
      { action: 'staff.unblocked', reason: null },
    ]);
  });

  it('сброс пароля: старый пароль и сеансы недействительны, временная блокировка снята (№150)', async () => {
    const u = await createUser(t.pool, 'warehouse');
    const old = await loginAs(t.app, u.login, PASSWORD);
    await t.pool.query(`update users set locked_until = now() + interval '10 minutes' where id = $1`, [u.id]);

    const res = await ownerAgent.post(`/api/staff/${u.id}/reset-password`).send({ confirmPassword: owner.password }).expect(200);
    const temp = res.body.temporaryPassword as string;
    expect(res.body.member.mustChangePassword).toBe(true);

    await old.get('/api/auth/me').expect(401);
    await agent(t.app).post('/api/auth/login').send({ login: u.login, password: PASSWORD }).expect(401);
    const fresh = await loginAs(t.app, u.login, temp);
    await fresh.get('/api/staff').expect(403); // склад: и так нет прав, но сначала — смена пароля
    const me = await fresh.get('/api/auth/me').expect(200);
    expect(me.body.mustChangePassword).toBe(true);
    expect(await auditActions(t.pool, u.id)).toContain('staff.password_reset');
  });

  it('изменение данных и роли пишется в журнал «было → стало»', async () => {
    const u = await createUser(t.pool, 'manager');
    await ownerAgent
      .patch(`/api/staff/${u.id}`)
      .send({ role: 'accountant', fullName: 'Новое Имя Сотрудника', confirmPassword: owner.password })
      .expect(200);
    const { rows } = await t.pool.query(
      `select old_values, new_values from audit_log where object_id = $1 and action = 'staff.updated'`,
      [u.id],
    );
    expect(rows[0].old_values).toMatchObject({ role: 'manager', fullName: 'Тест manager' });
    expect(rows[0].new_values).toMatchObject({ role: 'accountant', fullName: 'Новое Имя Сотрудника' });
  });

  it('несуществующий или неправильный номер сотрудника — 404', async () => {
    await ownerAgent.post('/api/staff/00000000-0000-0000-0000-000000000000/reset-password').send({ confirmPassword: owner.password }).expect(404);
    await ownerAgent.patch('/api/staff/abc').send({ confirmPassword: owner.password }).expect(404);
  });
});
