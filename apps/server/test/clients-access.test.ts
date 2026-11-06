import { ROLES, type Role } from '@mars/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addClient, fakeClient } from './clients-helpers';
import {
  PASSWORD,
  clearAttempts,
  createTestApp,
  createUser,
  ensureOwner,
  loginAs,
  type Agent,
  type CreatedUser,
  type TestApp,
} from './helpers';

const ids = (res: { body: { rows: Array<{ id: string }> } }) => res.body.rows.map((r) => r.id);

describe('клиенты: кто что видит (ТЗ 1.1, раздел 8; №26, №29, №91)', () => {
  let t: TestApp;
  const agents = {} as Record<Role, Agent>;
  const users = {} as Record<Role, CreatedUser>;
  let mgrB: CreatedUser;
  let b: Agent;
  let clientA: string;
  let clientB: string;

  beforeAll(async () => {
    t = await createTestApp();
    await clearAttempts(t.pool);
    users.owner = await ensureOwner(t.pool);
    agents.owner = await loginAs(t.app, users.owner.login, users.owner.password);
    for (const role of ROLES.filter((r) => r !== 'owner')) {
      users[role] = await createUser(t.pool, role);
      agents[role] = await loginAs(t.app, users[role].login, PASSWORD);
    }
    mgrB = await createUser(t.pool, 'manager');
    b = await loginAs(t.app, mgrB.login, PASSWORD);
    clientA = await addClient(agents.chief_manager, users.manager.id);
    clientB = await addClient(agents.chief_manager, mgrB.id);
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
  });

  // Раздел 8 ТЗ: «Клиенты» — владелец (все), главный менеджер (все), менеджер (свои); остальным — нет.
  const EXPECT: Record<Role, 'all' | 'own' | 'none'> = {
    owner: 'all',
    chief_manager: 'all',
    manager: 'own',
    cashier: 'none',
    accountant: 'none',
    warehouse: 'none',
    cutter: 'none',
  };

  it.each(ROLES)('%s: доступ к реестру клиентов', async (role) => {
    const list = await agents[role].get('/api/clients');
    if (EXPECT[role] === 'none') {
      expect(list.status).toBe(403);
      await agents[role].get(`/api/clients/${clientA}`).expect(403);
      await agents[role].post('/api/clients').send(fakeClient()).expect(403);
      return;
    }
    expect(list.status).toBe(200);
    expect(ids(list)).toContain(clientA);
    if (EXPECT[role] === 'all') expect(ids(list)).toContain(clientB);
    else expect(ids(list)).not.toContain(clientB);
  });

  it('менеджер не открывает чужого клиента даже по прямому адресу — «не найдено» (№26)', async () => {
    const res = await agents.manager.get(`/api/clients/${clientB}`).expect(404);
    expect(res.body.code).toBe('NOT_FOUND');
    await agents.manager.post(`/api/clients/${clientB}/contacts`).send({ fullName: 'Чужой', roles: [] }).expect(404);
    await agents.manager.post(`/api/clients/${clientB}/calls`).send({ result: 'no_need' }).expect(404);
  });

  it('менеджер не передаёт клиентов и не выдаёт доступ', async () => {
    await agents.manager.post(`/api/clients/${clientA}/transfer`).send({ toManagerId: mgrB.id }).expect(403);
    await agents.manager.get('/api/client-access/grants').expect(403);
    await agents.manager.post('/api/client-access/grants').send({ managerId: mgrB.id, scope: 'all' }).expect(403);
  });

  it('чужой клиент: запрос → разовое разрешение, ответственный не меняется (№29)', async () => {
    const nameB = (await b.get(`/api/clients/${clientB}`)).body.name;
    const dup = await agents.manager.post('/api/clients/check-duplicates').send({ name: nameB });
    expect(dup.body[0]).toMatchObject({ clientId: clientB, canOpen: false, requestPending: false });

    await agents.manager.post(`/api/clients/${clientB}/access-request`).send({ comment: 'Клиент позвонил мне' }).expect(204);
    // Повторное нажатие не создаёт второй запрос
    await agents.manager.post(`/api/clients/${clientB}/access-request`).send({}).expect(204);
    const reqs = await agents.chief_manager.get('/api/client-access/requests').expect(200);
    const mine = reqs.body.filter((r: { clientId: string; requestedById: string }) => r.clientId === clientB && r.requestedById === users.manager.id);
    expect(mine).toHaveLength(1);

    await agents.chief_manager.post(`/api/client-access/requests/${mine[0].id}/decide`).send({ decision: 'one_time' }).expect(204);
    const card = await agents.manager.get(`/api/clients/${clientB}`).expect(200);
    // К3-2: карточку видно, заказ оформить можно, основные данные менять нельзя
    expect(card.body).toMatchObject({ canEdit: false, canOrder: true, oneTimeAccess: true, manager: { id: mgrB.id } });
    await agents.manager.patch(`/api/clients/${clientB}`).send({ ...fakeClient(), version: card.body.version }).expect(403);
    await agents.manager.post(`/api/clients/${clientB}/branches`).send({ name: 'Филиал' }).expect(403);
    await agents.manager.post(`/api/clients/${clientB}/contacts`).send({ fullName: 'Чужой', roles: [] }).expect(403);
    // Разрешение выдал главный менеджер — это видно в журнале
    const { rows } = await t.pool.query(
      `select a.action, u.role from audit_log a join users u on u.id = a.actor_id
        where a.object_id = $1 and a.action in ('client.access_requested', 'client.access_decided') order by a.id`,
      [clientB],
    );
    expect(rows.slice(-2)).toEqual([
      { action: 'client.access_requested', role: 'manager' },
      { action: 'client.access_decided', role: 'chief_manager' },
    ]);
    // Погашенное разрешение (после заказа, шаг «Заказы») доступ закрывает
    await t.pool.query(`update client_access_grants set used_at = now() where manager_id = $1 and client_id = $2 and one_time`, [users.manager.id, clientB]);
    await agents.manager.get(`/api/clients/${clientB}`).expect(404);
    // Решённый запрос повторно не решается
    await agents.chief_manager.post(`/api/client-access/requests/${mine[0].id}/decide`).send({ decision: 'transfer' }).expect(409);
  });

  it('чужой клиент: передача по запросу и отказ', async () => {
    const c1 = await addClient(agents.chief_manager, mgrB.id);
    const c2 = await addClient(agents.chief_manager, mgrB.id);
    await agents.manager.post(`/api/clients/${c1}/access-request`).send({}).expect(204);
    await agents.manager.post(`/api/clients/${c2}/access-request`).send({}).expect(204);
    const reqs = (await agents.owner.get('/api/client-access/requests')).body as Array<{ id: string; clientId: string }>;
    await agents.owner.post(`/api/client-access/requests/${reqs.find((r) => r.clientId === c1)!.id}/decide`).send({ decision: 'transfer' }).expect(204);
    await agents.owner.post(`/api/client-access/requests/${reqs.find((r) => r.clientId === c2)!.id}/decide`).send({ decision: 'refuse' }).expect(204);
    expect((await agents.manager.get(`/api/clients/${c1}`).expect(200)).body).toMatchObject({ canEdit: true, manager: { id: users.manager.id } });
    await b.get(`/api/clients/${c1}`).expect(404);
    await agents.manager.get(`/api/clients/${c2}`).expect(404);
  });

  it('доступ к клиентам коллеги: просмотр и изменение отдельно, отзыв сразу (№26)', async () => {
    const viewer = await createUser(t.pool, 'manager');
    const v = await loginAs(t.app, viewer.login, PASSWORD);
    const g = await agents.chief_manager
      .post('/api/client-access/grants')
      .send({ managerId: viewer.id, scope: 'manager', targetManagerId: mgrB.id, canEdit: false })
      .expect(201);
    expect(ids(await v.get('/api/clients'))).toContain(clientB);
    const card = await v.get(`/api/clients/${clientB}`).expect(200);
    expect(card.body).toMatchObject({ canEdit: false, canOrder: false });
    await v.patch(`/api/clients/${clientB}`).send({ ...fakeClient(), version: card.body.version }).expect(403);

    await agents.chief_manager.post(`/api/client-access/grants/${g.body.id}/revoke`).expect(204);
    await v.get(`/api/clients/${clientB}`).expect(404);

    await agents.chief_manager.post('/api/client-access/grants').send({ managerId: viewer.id, scope: 'all', canEdit: true }).expect(201);
    expect((await v.get(`/api/clients/${clientB}`).expect(200)).body.canEdit).toBe(true);
  });

  it('филиал закреплён за другим менеджером (№91): тот видит клиента и ведёт контакты, но не меняет карточку', async () => {
    const id = await addClient(agents.chief_manager, mgrB.id);
    const branch = await b.post(`/api/clients/${id}/branches`).send({ name: 'Филиал Самарканд', address: 'Самарканд' }).expect(201);
    await agents.manager.get(`/api/clients/${id}`).expect(404);
    // Менеджера филиала назначает только руководство
    await b.put(`/api/clients/${id}/branches/${branch.body.id}/manager`).send({ managerId: users.manager.id }).expect(403);
    await agents.chief_manager.put(`/api/clients/${id}/branches/${branch.body.id}/manager`).send({ managerId: users.manager.id }).expect(204);

    const card = await agents.manager.get(`/api/clients/${id}`).expect(200);
    // К3-4: контакты, водители и разговоры — да; основные данные — нет
    expect(card.body).toMatchObject({ canEdit: false, canWork: true, canOrder: true });
    expect(card.body.branches[0].manager.id).toBe(users.manager.id);
    await agents.manager.post(`/api/clients/${id}/drivers`).send({ fullName: 'Водитель филиала' }).expect(201);
    await agents.manager.post(`/api/clients/${id}/calls`).send({ result: 'no_need' }).expect(204);
    await agents.manager.post(`/api/clients/${id}/branches`).send({ name: 'Ещё филиал' }).expect(403);
    await agents.manager
      .post(`/api/clients/${id}/contacts`)
      .send({ fullName: 'Кладовщик филиала', branchId: branch.body.id, roles: ['receiving'] })
      .expect(201);
    await agents.manager.patch(`/api/clients/${id}`).send({ ...fakeClient(), version: card.body.version }).expect(403);
    expect(card.body.assignments.some((x: { branchName: string }) => x.branchName === 'Филиал Самарканд')).toBe(true);
  });

  it('передача всех клиентов уволенного менеджера коллеге; старые записи сохраняются (№26)', async () => {
    const leaving = await createUser(t.pool, 'manager');
    const c1 = await addClient(agents.chief_manager, leaving.id);
    const c2 = await addClient(agents.chief_manager, leaving.id);
    const list = await agents.chief_manager.get(`/api/clients?managerId=${leaving.id}`).expect(200);
    expect(ids(list).sort()).toEqual([c1, c2].sort());
    const res = await agents.chief_manager
      .post('/api/clients/transfer')
      .send({ clientIds: [c1, c2], toManagerId: mgrB.id, reason: 'Увольнение' })
      .expect(200);
    expect(res.body.moved).toBe(2);
    expect(ids(await b.get('/api/clients'))).toEqual(expect.arrayContaining([c1, c2]));
    const card = await b.get(`/api/clients/${c1}`).expect(200);
    expect(card.body.assignments[0]).toMatchObject({ reason: 'Увольнение', to: expect.any(String) });
  });

  it('сводка для «Моих дел»: заявки и запросы видит руководство, менеджер — свои', async () => {
    await agents.manager.post('/api/clients').send(fakeClient()).expect(201);
    const m = await agents.manager.get('/api/clients/summary').expect(200);
    expect(m.body.pendingMine).toBeGreaterThanOrEqual(1);
    expect(m.body.pendingToConfirm).toBe(0);
    const g = await agents.chief_manager.get('/api/clients/summary').expect(200);
    expect(g.body.pendingToConfirm).toBeGreaterThanOrEqual(1);
    await agents.cashier.get('/api/clients/summary').expect(403);
  });
});
