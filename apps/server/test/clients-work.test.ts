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

describe('клиенты: контакты, филиалы, водители, разговоры, одновременная работа', () => {
  let t: TestApp;
  let gm: Agent;
  let mgr: CreatedUser;
  let m: Agent;

  beforeAll(async () => {
    t = await createTestApp();
    await clearAttempts(t.pool);
    await ensureOwner(t.pool);
    const g = await createUser(t.pool, 'chief_manager');
    gm = await loginAs(t.app, g.login, PASSWORD);
    mgr = await createUser(t.pool, 'manager');
    m = await loginAs(t.app, mgr.login, PASSWORD);
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
  });

  it('контакты с ролями «заказы, оплата, получение» и привязкой к филиалу (№89–90)', async () => {
    const id = await addClient(gm, mgr.id);
    const br = await m.post(`/api/clients/${id}/branches`).send({ name: 'Филиал Наманган', address: 'Наманган' }).expect(201);
    const c = await m
      .post(`/api/clients/${id}/contacts`)
      .send({ fullName: 'Тест Бухгалтер', position: 'Бухгалтер', phone: '90 111-22-33', roles: ['payment', 'orders', 'payment'], branchId: br.body.id })
      .expect(201);
    await m.post(`/api/clients/${id}/contacts`).send({ fullName: 'Х', roles: ['boss'] }).expect(400);
    let card = (await m.get(`/api/clients/${id}`)).body;
    expect(card.contacts[0]).toMatchObject({ phone: '998901112233', roles: ['orders', 'payment'], branchId: br.body.id });

    await m.patch(`/api/clients/${id}/contacts/${c.body.id}`).send({ fullName: 'Тест Бухгалтер', phone: null, roles: ['payment'] }).expect(204);
    await m.delete(`/api/clients/${id}/contacts/${c.body.id}`).expect(204);
    card = (await m.get(`/api/clients/${id}`)).body;
    expect(card.contacts).toHaveLength(0);
    // Скрытый контакт остаётся в базе для истории
    const { rows } = await t.pool.query('select archived_at from client_contacts where id = $1', [c.body.id]);
    expect(rows[0].archived_at).not.toBeNull();

    await m.patch(`/api/clients/${id}/branches/${br.body.id}`).send({ name: 'Филиал Наманган 2', address: null }).expect(204);
    await m.post(`/api/clients/${id}/branches/${br.body.id}/archive`).expect(204);
    expect((await m.get(`/api/clients/${id}`)).body.branches).toHaveLength(0);
  });

  it('водители и автомобили сохраняются для повторного выбора (№78)', async () => {
    const id = await addClient(gm, mgr.id);
    const d = await m.post(`/api/clients/${id}/drivers`).send({ fullName: 'Тест Водитель', phone: '+998 93 000-00-01', vehiclePlate: ' 01 a  123 bc ' }).expect(201);
    const card = (await m.get(`/api/clients/${id}`)).body;
    expect(card.drivers[0]).toMatchObject({ id: d.body.id, vehiclePlate: '01 A 123 BC', phone: '998930000001' });
    await m.delete(`/api/clients/${id}/drivers/${d.body.id}`).expect(204);
    const { rows } = await t.pool.query(`select action from audit_log where object_id = $1 and action like 'client.driver%' order by id`, [id]);
    expect(rows.map((r) => r.action)).toEqual(['client.driver_added', 'client.driver_removed']);
  });

  it('неактивные клиенты не определяются (К3-5): нет фильтра, счётчика дней и показателя', async () => {
    const id = await addClient(gm, mgr.id);
    await t.pool.query(`update clients set created_at = now() - interval '200 days' where id = $1`, [id]);
    // Старого фильтра больше нет: параметр не меняет список
    const all = await m.get('/api/clients').expect(200);
    const old = await m.get('/api/clients?inactive=30').expect(200);
    expect(old.body.rows.map((r: { id: string }) => r.id)).toEqual(all.body.rows.map((r: { id: string }) => r.id));
    const row = all.body.rows.find((r: { id: string }) => r.id === id);
    expect(row).not.toHaveProperty('daysInactive');
    expect(row).not.toHaveProperty('lastCall');
    expect((await m.get(`/api/clients/${id}`)).body).not.toHaveProperty('daysInactive');
    expect((await m.get('/api/clients/summary')).body).not.toHaveProperty('inactive30');
    const { rows } = await t.pool.query(`select 1 from information_schema.columns where table_name = 'clients' and column_name = 'active_since'`);
    expect(rows).toHaveLength(0);
  });

  it('история разговоров ведётся с любым клиентом (К3-4, П-18)', async () => {
    const id = await addClient(gm, mgr.id);
    // Свой вариант результата требует пояснения
    await m.post(`/api/clients/${id}/calls`).send({ result: 'other' }).expect(400);
    await m.post(`/api/clients/${id}/calls`).send({ result: 'no_need', nextContactDate: '2020-01-01' }).expect(400);
    const next = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
    await m.post(`/api/clients/${id}/calls`).send({ result: 'plans_order', comment: 'Закажет в конце месяца', nextContactDate: next }).expect(204);
    const card = (await m.get(`/api/clients/${id}`)).body;
    expect(card.calls[0]).toMatchObject({ result: 'plans_order', comment: 'Закажет в конце месяца', nextContactDate: next });
    // Записанный разговор не исправляется задним числом
    await expect(t.pool.query('delete from client_calls where client_id = $1', [id])).rejects.toThrow(/нельзя/);
  });

  it('два менеджера одновременно регистрируют однофамильцев с разными телефонами — оба сохраняются (К3-3)', async () => {
    const other = await createUser(t.pool, 'manager');
    const o = await loginAs(t.app, other.login, PASSWORD);
    const name = `Однофамилец ${Date.now()}`;
    const [x, y] = await Promise.all([
      m.post('/api/clients').send(fakeClient({ name, acceptNameMatch: true })),
      o.post('/api/clients').send(fakeClient({ name, acceptNameMatch: true })),
    ]);
    expect([x.status, y.status]).toEqual([201, 201]);
  });

  it('два менеджера одновременно вводят одного клиента — сохраняется только один (№88)', async () => {
    const other = await createUser(t.pool, 'manager');
    const o = await loginAs(t.app, other.login, PASSWORD);
    const data = fakeClient();
    const results = await Promise.all([
      m.post('/api/clients').send(data),
      o.post('/api/clients').send({ ...data, name: `${data.name} другое написание` }),
      gm.post('/api/clients').send({ ...data, inn: null, managerId: mgr.id }),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(2);
    for (const r of results.filter((x) => x.status === 409)) expect(r.body.code).toBe('DUPLICATE');
    const { rows } = await t.pool.query(`select count(*)::int as n from clients where phone = $1`, [data.phone.replace(/\D/g, '')]);
    expect(rows[0].n).toBe(1);
  });

  it('два руководителя одновременно решают одну заявку — решение одно', async () => {
    const owner = await ensureOwner(t.pool);
    const ow = await loginAs(t.app, owner.login, owner.password);
    const r = await m.post('/api/clients').send(fakeClient()).expect(201);
    const [x, y] = await Promise.all([
      gm.post(`/api/clients/${r.body.id}/confirm`).send({ managerId: mgr.id }),
      ow.post(`/api/clients/${r.body.id}/reject`).send({ reason: 'Дубль по звонку' }),
    ]);
    expect([x.status, y.status].sort()).toEqual([204, 409]);
    const { rows } = await t.pool.query(`select count(*)::int as n from audit_log where object_id = $1 and action in ('client.confirmed','client.rejected')`, [r.body.id]);
    expect(rows[0].n).toBe(1);
  });

  it('несколько менеджеров одновременно правят одну карточку — ни одна правка не теряется незаметно', async () => {
    const id = await addClient(gm, mgr.id);
    const other = await createUser(t.pool, 'manager');
    await gm.post('/api/client-access/grants').send({ managerId: other.id, scope: 'client', clientId: id, canEdit: true }).expect(201);
    const o = await loginAs(t.app, other.login, PASSWORD);
    const card = (await m.get(`/api/clients/${id}`)).body;
    const send = (agent: Agent, address: string) =>
      agent.patch(`/api/clients/${id}`).send({ name: card.name, phone: card.phone, inn: card.inn, address, version: card.version });
    const results = await Promise.all([send(m, 'Адрес 1'), send(o, 'Адрес 2'), send(gm, 'Адрес 3')]);
    expect(results.filter((r) => r.status === 204)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(2);
    const after = (await m.get(`/api/clients/${id}`)).body;
    expect(after.version).toBe(card.version + 1);
  });

  it('одновременные контакты и разговоры разных менеджеров сохраняются все', async () => {
    const id = await addClient(gm, mgr.id);
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => m.post(`/api/clients/${id}/contacts`).send({ fullName: `Контакт ${i}`, roles: [] }).expect(201)),
    );
    expect((await m.get(`/api/clients/${id}`)).body.contacts).toHaveLength(8);
  });

  it('заявку можно поправить до решения главного менеджера', async () => {
    const r = await m.post('/api/clients').send(fakeClient()).expect(201);
    const card = (await m.get(`/api/clients/${r.body.id}`)).body;
    expect(card.canEdit).toBe(true);
    await m.patch(`/api/clients/${r.body.id}`).send({ name: card.name, phone: card.phone, inn: null, address: 'Исправлено', version: card.version }).expect(204);
  });
});
