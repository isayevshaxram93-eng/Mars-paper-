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

describe('клиенты: заявка, подтверждение, дубли, карточка', () => {
  let t: TestApp;
  let gm: Agent;
  let mgrA: CreatedUser;
  let a: Agent;
  let mgrB: CreatedUser;
  let b: Agent;

  beforeAll(async () => {
    t = await createTestApp();
    await clearAttempts(t.pool);
    await ensureOwner(t.pool);
    const g = await createUser(t.pool, 'chief_manager');
    gm = await loginAs(t.app, g.login, PASSWORD);
    mgrA = await createUser(t.pool, 'manager');
    a = await loginAs(t.app, mgrA.login, PASSWORD);
    mgrB = await createUser(t.pool, 'manager');
    b = await loginAs(t.app, mgrB.login, PASSWORD);
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
  });

  it('менеджер подаёт заявку — клиент ждёт главного менеджера и в базу ещё не попал (№28)', async () => {
    const data = fakeClient();
    const res = await a.post('/api/clients').send(data).expect(201);
    expect(res.body.status).toBe('pending');
    const card = await a.get(`/api/clients/${res.body.id}`).expect(200);
    expect(card.body).toMatchObject({ status: 'pending', manager: null, canManage: false });
    expect(card.body.phone).toMatch(/^998\d{9}$/);

    // В основном списке заявки нет, в «Мои заявки» — есть
    const all = await a.get('/api/clients').expect(200);
    expect(all.body.rows.map((r: { id: string }) => r.id)).not.toContain(res.body.id);
    const mine = await a.get('/api/clients?view=mine_requests').expect(200);
    expect(mine.body.rows.map((r: { id: string }) => r.id)).toContain(res.body.id);

    // Другой менеджер о заявке не знает
    await b.get(`/api/clients/${res.body.id}`).expect(404);

    // Главный менеджер видит её среди ожидающих и подтверждает, назначая менеджера
    const pending = await gm.get('/api/clients?view=pending').expect(200);
    expect(pending.body.rows.map((r: { id: string }) => r.id)).toContain(res.body.id);
    await gm.post(`/api/clients/${res.body.id}/confirm`).send({ managerId: mgrA.id }).expect(204);
    const after = await a.get(`/api/clients/${res.body.id}`).expect(200);
    expect(after.body.status).toBe('active');
    expect(after.body.manager.id).toBe(mgrA.id);
    expect(after.body.assignments).toHaveLength(1);
  });

  it('главный менеджер может отклонить заявку с причиной; повторно её не рассмотреть', async () => {
    const res = await a.post('/api/clients').send(fakeClient()).expect(201);
    await gm.post(`/api/clients/${res.body.id}/reject`).send({ reason: 'Ошибка ввода' }).expect(204);
    const card = await a.get(`/api/clients/${res.body.id}`).expect(200);
    expect(card.body).toMatchObject({ status: 'rejected', rejectReason: 'Ошибка ввода', canEdit: false });
    await gm.post(`/api/clients/${res.body.id}/confirm`).send({ managerId: mgrA.id }).expect(409);
  });

  it('менеджер не может сам подтвердить заявку или назначить себе клиента', async () => {
    const res = await a.post('/api/clients').send(fakeClient()).expect(201);
    await a.post(`/api/clients/${res.body.id}/confirm`).send({ managerId: mgrA.id }).expect(403);
    await a.post(`/api/clients/${res.body.id}/reject`).send({ reason: 'нет' }).expect(403);
  });

  it('главный менеджер добавляет клиента сразу и обязан указать ответственного', async () => {
    await gm.post('/api/clients').send(fakeClient()).expect(400);
    const id = await addClient(gm, mgrB.id);
    const card = await b.get(`/api/clients/${id}`).expect(200);
    expect(card.body).toMatchObject({ status: 'active', canEdit: true });
    // Ответственным может быть только действующий менеджер
    const cashier = await createUser(t.pool, 'cashier');
    await gm.post('/api/clients').send({ ...fakeClient(), managerId: cashier.id }).expect(400);
  });

  it('настоящие дубли по телефону и ИНН запрещены — даже в другой записи (№88, К3-3)', async () => {
    const first = fakeClient({ name: 'ООО «Гама-Принт Тест»' });
    const id = await addClient(gm, mgrA.id, first);

    const digits = first.phone.replace(/\D/g, '').slice(3);
    const byPhone = await b.post('/api/clients').send(fakeClient({ phone: digits })).expect(409);
    expect(byPhone.body.code).toBe('DUPLICATE');
    expect(byPhone.body.duplicates[0]).toMatchObject({ field: 'phone', clientId: id, canOpen: false, blocking: true });
    expect(byPhone.body.duplicates[0].managerName).toBeTruthy();
    // Подтверждение «это другой клиент» не обходит запрет по телефону
    await b.post('/api/clients').send(fakeClient({ phone: digits, acceptNameMatch: true })).expect(409);

    const byInn = await b.post('/api/clients').send(fakeClient({ inn: first.inn.split('').join(' ') })).expect(409);
    expect(byInn.body.duplicates[0]).toMatchObject({ field: 'inn', blocking: true });

    // Свой клиент: можно открыть
    const own = await a.post('/api/clients/check-duplicates').send({ phone: first.phone }).expect(200);
    expect(own.body[0]).toMatchObject({ field: 'phone', canOpen: true });
  });

  it('одинаковое ФИО при разных телефоне и ИНН: предупреждение, затем регистрация с подтверждением (К3-3)', async () => {
    const name = `Тестов Тест ${Date.now()}`;
    const firstId = await addClient(gm, mgrA.id, { name });

    // Без подтверждения — предупреждение о возможном дубле, клиент не создан
    const warn = await b.post('/api/clients').send(fakeClient({ name: name.toUpperCase() })).expect(409);
    expect(warn.body.code).toBe('NAME_MATCH');
    expect(warn.body.duplicates[0]).toMatchObject({ field: 'name', clientId: firstId, blocking: false });

    const check = await b.post('/api/clients/check-duplicates').send({ name }).expect(200);
    expect(check.body[0]).toMatchObject({ field: 'name', blocking: false });

    // Менеджер подтверждает «это другой клиент» — заявка принята, подтверждение в журнале
    const ok = await b.post('/api/clients').send(fakeClient({ name, acceptNameMatch: true })).expect(201);
    const { rows } = await t.pool.query(`select new_values from audit_log where object_id = $1 and action = 'client.requested'`, [ok.body.id]);
    expect(rows[0].new_values.sameNameConfirmed).toEqual([firstId]);

    // Главный менеджер подтверждает заявку — в базе два клиента с одним ФИО
    await gm.post(`/api/clients/${ok.body.id}/confirm`).send({ managerId: mgrB.id }).expect(204);
    const list = await gm.get(`/api/clients?q=${encodeURIComponent(name)}`).expect(200);
    expect(list.body.rows).toHaveLength(2);

    // Правка других полей однофамильца не требует повторного подтверждения
    const card = (await b.get(`/api/clients/${ok.body.id}`)).body;
    await b.patch(`/api/clients/${ok.body.id}`).send({ name: card.name, phone: card.phone, inn: card.inn, address: 'Другой адрес', version: card.version }).expect(204);
  });

  it('переименование в существующее имя тоже требует подтверждения', async () => {
    const taken = `Занятое Имя ${Date.now()}`;
    await addClient(gm, mgrA.id, { name: taken });
    const id = await addClient(gm, mgrA.id);
    const card = (await a.get(`/api/clients/${id}`)).body;
    const body = { name: taken, phone: card.phone, inn: card.inn, address: card.address, version: card.version };
    const res = await a.patch(`/api/clients/${id}`).send(body).expect(409);
    expect(res.body.code).toBe('NAME_MATCH');
    await a.patch(`/api/clients/${id}`).send({ ...body, acceptNameMatch: true }).expect(204);
  });

  it('отклонённая заявка не мешает добавить клиента правильно', async () => {
    const data = fakeClient();
    const r = await a.post('/api/clients').send(data).expect(201);
    await gm.post(`/api/clients/${r.body.id}/reject`).send({ reason: 'Дубль' }).expect(204);
    await a.post('/api/clients').send(data).expect(201);
  });

  it('проверка полей: название, телефон, ИНН', async () => {
    for (const bad of [{ name: 'А' }, { phone: '123' }, { phone: 'нет' }, { inn: '12345' }]) {
      const res = await a.post('/api/clients').send(fakeClient(bad)).expect(400);
      expect(res.body.code).toBe('VALIDATION');
    }
    // ИНН и адрес необязательны (В-27: минимальная карточка)
    await a.post('/api/clients').send({ name: fakeClient().name, phone: fakeClient().phone }).expect(201);
  });

  it('изменение карточки: журнал «было → стало», защита от перезаписи чужих правок', async () => {
    const id = await addClient(gm, mgrA.id);
    const card = (await a.get(`/api/clients/${id}`)).body;
    await a
      .patch(`/api/clients/${id}`)
      .send({ name: card.name, phone: card.phone, inn: card.inn, address: 'Новый адрес', version: card.version })
      .expect(204);
    // Вторая правка со старой версией — отказ, а не тихая перезапись
    const stale = await gm
      .patch(`/api/clients/${id}`)
      .send({ name: card.name, phone: card.phone, inn: card.inn, address: 'Другой адрес', version: card.version })
      .expect(409);
    expect(stale.body.code).toBe('CONFLICT');
    const { rows } = await t.pool.query(
      `select old_values, new_values from audit_log where object_id = $1 and action = 'client.updated'`,
      [id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].old_values.address).toBe('Ташкент, тестовая улица 1');
    expect(rows[0].new_values.address).toBe('Новый адрес');
  });

  it('поиск по названию, по телефону в любой записи и по телефону контакта', async () => {
    const id = await addClient(gm, mgrA.id, { name: 'Бумажный Мир Поиск' });
    const card = (await a.get(`/api/clients/${id}`)).body;
    const byName = await a.get(`/api/clients?q=${encodeURIComponent('бумажный мир')}`).expect(200);
    expect(byName.body.rows.map((r: { id: string }) => r.id)).toContain(id);
    const tail = card.phone.slice(-7);
    const byPhone = await a.get(`/api/clients?q=${encodeURIComponent(`${tail.slice(0, 3)}-${tail.slice(3, 5)}`)}`).expect(200);
    expect(byPhone.body.rows.map((r: { id: string }) => r.id)).toContain(id);
    await a.post(`/api/clients/${id}/contacts`).send({ fullName: 'Тест Контакт', phone: '+998 77 700-11-22', roles: ['payment'] }).expect(201);
    const byContact = await a.get('/api/clients?q=7001122').expect(200);
    expect(byContact.body.rows.map((r: { id: string }) => r.id)).toContain(id);
  });

  it('клиента нельзя удалить даже командой базы; история передач и разговоров только добавляется', async () => {
    const id = await addClient(gm, mgrA.id);
    await expect(t.pool.query('delete from clients where id = $1', [id])).rejects.toThrow(/нельзя/);
    await expect(t.pool.query('update client_assignments set reason = $2 where client_id = $1', [id, 'x'])).rejects.toThrow(/нельзя/);
  });

  it('карточка готова к истории заказов: пока заказов нет, список пуст', async () => {
    const id = await addClient(gm, mgrA.id);
    const card = await a.get(`/api/clients/${id}`).expect(200);
    expect(card.body.orders).toEqual([]);
    expect(card.body.lastPurchaseAt).toBeNull();
  });

  it('все изменения клиентов записываются в журнал', async () => {
    const r = await a.post('/api/clients').send(fakeClient()).expect(201);
    await gm.post(`/api/clients/${r.body.id}/confirm`).send({ managerId: mgrB.id }).expect(204);
    const { rows } = await t.pool.query(`select action from audit_log where object_id = $1 order by id`, [r.body.id]);
    expect(rows.map((x) => x.action)).toEqual(['client.requested', 'client.confirmed']);
  });
});
