import { ROLES, type Role } from '@mars/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addClient } from './clients-helpers';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { pricedProduct } from './orders-helpers';

/**
 * Шаг 9 «Управление», блок 1 (docs/18): настройки (У9-17) и временный заместитель заведующего
 * складом (№22, У9-23). Все данные вымышленные.
 */
describe('управление: настройки и заместитель', () => {
  let t: TestApp;
  const agents = {} as Record<Role, Agent>;
  const users = {} as Record<Role, CreatedUser>;
  const gm = () => agents.chief_manager;

  beforeAll(async () => {
    t = await createTestApp();
    await clearAttempts(t.pool);
    users.owner = await ensureOwner(t.pool);
    agents.owner = await loginAs(t.app, users.owner.login, users.owner.password);
    for (const role of ROLES.filter((r) => r !== 'owner')) {
      users[role] = await createUser(t.pool, role);
      agents[role] = await loginAs(t.app, users[role].login, PASSWORD);
    }
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
  });

  it('настройки видят и меняют только владелец и ГМ; каждое изменение — в журнале «было → стало»', async () => {
    for (const role of ROLES) {
      const can = role === 'owner' || role === 'chief_manager';
      expect((await agents[role].get('/api/settings')).status, role).toBe(can ? 200 : 403);
      expect((await agents[role].put('/api/settings').send({ paymentReminderDays: 3 })).status, role).toBe(can ? 200 : 403);
    }
    const before = (await gm().get('/api/settings').expect(200)).body;
    expect(before.sheetCountTolerance).toBeGreaterThanOrEqual(0);
    expect(before.reminderTemplates.ru).toContain('{client}');
    const company = { name: 'ТЕСТ — ООО «Пример»', address: 'г. Ташкент, вымышленная ул., 1', inn: '123456789', bank: 'Тестовый банк', mfo: '00000', account: '20208000000000000001', phone: '+998 71 000-00-00', email: '' };
    const after = (await gm().put('/api/settings').send({ company, sheetCountTolerance: 150, paymentReminderDays: 5 }).expect(200)).body;
    // Дополнительные реквизиты (docs/23), не переданные в запросе, — пустые.
    expect(after.company).toEqual({ ...company, vatCode: '', oked: '', director: '', accountant: '' });
    expect(after.sheetCountTolerance).toBe(150);
    expect(after.paymentReminderDays).toBe(5);
    const { rows } = await t.pool.query(
      `select object_id, old_values, new_values from audit_log where action = 'settings.changed' and actor_id = $1 order by id desc limit 3`,
      [users.chief_manager.id],
    );
    const tol = rows.find((r) => r.object_id === 'sheet_count_tolerance');
    expect(tol.old_values.sheetCountTolerance).toBe(before.sheetCountTolerance);
    expect(tol.new_values.sheetCountTolerance).toBe(150);
    expect(rows.some((r) => r.object_id === 'company_requisites')).toBe(true);
    // Прежний адрес порога работает и подчиняется тем же правам.
    expect((await gm().get('/api/settings/sheet-count-tolerance').expect(200)).body.value).toBe(150);
    await agents.manager.put('/api/settings/sheet-count-tolerance').send({ value: 10 }).expect(403);
    await gm().put('/api/settings/sheet-count-tolerance').send({ value: 100 }).expect(204);
    // Неизвестная подстановка и неверные значения не принимаются.
    await gm().put('/api/settings').send({ reminderTemplates: { ru: 'Здравствуйте {name}, оплатите', uz: 'Assalomu alaykum {client}' } }).expect(400);
    await gm().put('/api/settings').send({ reserveDaysDefault: 5 }).expect(400);
    await gm().put('/api/settings').send({ company: { ...company, inn: 'ИНН' } }).expect(400);
  });

  it('срок резерва по умолчанию из настроек действует только на новые заказы (У9-17)', async () => {
    const g = await pricedProduct(gm(), 'roll_paper');
    const r = await gm().post('/api/stock/receipts').send({ groups: [{ ...g, units: [{ weightKg: '400.0' }, { weightKg: '410.0' }] }] }).expect(201);
    const units = (await agents.warehouse.get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await agents.warehouse.post(`/api/stock/receipts/${r.body.id}/confirm`).send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) }).expect(204);
    const clientId = await addClient(gm(), users.manager.id);
    await gm().put('/api/settings').send({ reserveDaysDefault: 3 }).expect(200);
    const first = await agents.manager.post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [units[0]!.id] }] }).expect(201);
    expect((await agents.manager.get('/api/settings/public').expect(200)).body.reserveDaysDefault).toBe(3);
    await gm().put('/api/settings').send({ reserveDaysDefault: 7 }).expect(200);
    const second = await agents.manager.post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [units[1]!.id] }] }).expect(201);
    expect((await gm().get(`/api/orders/${first.body.id}`)).body.reserveDays).toBe(3);
    expect((await gm().get(`/api/orders/${second.body.id}`)).body.reserveDays).toBe(7);
    await gm().put('/api/settings').send({ reserveDaysDefault: 3 }).expect(200);
  });

  it('заместителя назначает только владелец; права склада — только в срок, потом отключаются сами (№22)', async () => {
    const deputy = await createUser(t.pool, 'manager');
    const d = await loginAs(t.app, deputy.login, PASSWORD);
    expect((await d.get('/api/auth/me')).body.deputyUntil).toBeNull();
    await d.get('/api/orders/issue').expect(403);
    const startsAt = new Date(Date.now() - 60_000).toISOString();
    const endsAt = new Date(Date.now() + 3_600_000).toISOString();
    for (const role of ROLES.filter((r) => r !== 'owner')) {
      expect((await agents[role].post('/api/delegations').send({ userId: deputy.id, startsAt, endsAt })).status, role).toBe(403);
    }
    // Владельца и заведующего складом назначить нельзя; конец раньше начала — нельзя.
    await agents.owner.post('/api/delegations').send({ userId: users.owner.id, startsAt, endsAt }).expect(400);
    await agents.owner.post('/api/delegations').send({ userId: users.warehouse.id, startsAt, endsAt }).expect(400);
    await agents.owner.post('/api/delegations').send({ userId: deputy.id, startsAt: endsAt, endsAt: startsAt }).expect(400);
    const a = await agents.owner.post('/api/delegations').send({ userId: deputy.id, startsAt, endsAt, note: 'Отпуск заведующего (тест)' }).expect(201);
    // Пересечение по времени не допускается.
    await agents.owner.post('/api/delegations').send({ userId: deputy.id, startsAt, endsAt }).expect(409);
    const me = (await d.get('/api/auth/me').expect(200)).body;
    expect(me.deputyUntil).toBe(endsAt);
    await d.get('/api/orders/issue').expect(200);
    const list = (await agents.owner.get('/api/delegations').expect(200)).body;
    expect(list.find((x: { id: string }) => x.id === a.body.id).state).toBe('active');
    // Срок кончился — права исчезают без каких-либо действий.
    await t.pool.query(`update delegations set ends_at = now() - interval '1 second', starts_at = now() - interval '2 hours' where id = $1`, [a.body.id]);
    await d.get('/api/orders/issue').expect(403);
    expect((await d.get('/api/auth/me')).body.deputyUntil).toBeNull();
    await agents.owner.post(`/api/delegations/${a.body.id}/revoke`).send({ reason: 'Уже закончилось' }).expect(409);
    // Досрочная отмена.
    const b = await agents.owner.post('/api/delegations').send({ userId: deputy.id, startsAt: new Date().toISOString(), endsAt }).expect(201);
    await d.get('/api/orders/issue').expect(200);
    await agents.owner.post(`/api/delegations/${b.body.id}/revoke`).send({ reason: 'Заведующий вернулся' }).expect(204);
    await d.get('/api/orders/issue').expect(403);
    const { rows } = await t.pool.query(`select action from audit_log where object_id = $1 and action like 'delegation.%' order by id`, [deputy.id]);
    expect(rows.map((r) => r.action)).toEqual(['delegation.assigned', 'delegation.assigned', 'delegation.revoked']);
  });
});
