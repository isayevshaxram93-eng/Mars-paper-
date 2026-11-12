import { ROLES, type Role } from '@mars/shared';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addClient } from './clients-helpers';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { TEST_DRIVER, issueByWaybill, pricedProduct, sheetsLine, setRequisites } from './orders-helpers';

type G = { productId: string; formatId: string };

/**
 * Шаг 9, блок 2 (docs/18): накладные (У9-5…У9-7, У9-18…У9-21, У9-25), «Закрыт» (У9-8) и
 * «Закрыть по факту» (У9-22, У9-26). Все данные и деньги вымышленные.
 */
describe('накладные, выдача и закрытие заказа', () => {
  let t: TestApp;
  const agents = {} as Record<Role, Agent>;
  const users = {} as Record<Role, CreatedUser>;
  const gm = () => agents.chief_manager;
  const mgr = () => agents.manager;
  const wh = () => agents.warehouse;
  const cash = () => agents.cashier;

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

  const newClient = () => addClient(gm(), users.manager.id);
  async function inStock(g: G, weights: string[]) {
    const r = await gm().post('/api/stock/receipts').send({ groups: [{ ...g, units: weights.map((w) => ({ weightKg: w })) }] }).expect(201);
    const units = (await wh().get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await wh().post(`/api/stock/receipts/${r.body.id}/confirm`).send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) }).expect(204);
    return units.map((u) => u.id);
  }
  const order = (id: string) => gm().get(`/api/orders/${id}`).expect(200).then((r) => r.body);
  const pay = (clientId: string, amount: number) => cash().post('/api/finance/payments').send({ clientId, amount, method: 'cash', idempotencyKey: randomUUID() }).expect(201);
  const unitState = async (id: string) => (await gm().get(`/api/stock/units/${id}`)).body.state as string;
  /** Заказ на целые рулоны: 10 000 сум за кг. */
  async function rolls(clientId: string, g: G, unitIds: string[]) {
    const o = await mgr().post('/api/orders').send({ clientId, lines: unitIds.map((u) => ({ kind: 'rolls', ...g, unitIds: [u] })) }).expect(201);
    return order(o.body.id);
  }

  it('менеджер оформляет накладную с водителем; склад выдаёт с отметкой подписи; заказ закрывается, водитель сохраняется у клиента', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [u1] = await inStock(g, ['400.0']);
    const clientId = await newClient();
    const o = await rolls(clientId, g, [u1!]);
    // Без оплаты накладная оформляется, но менеджер видит предупреждение (Ф8-2)
    const w = (await mgr().post('/api/waybills').send({ lineIds: [o.lines[0].id], driver: TEST_DRIVER, note: 'Тест' }).expect(201)).body;
    expect(w.number).toMatch(/^N-\d{6}$/);
    expect(w.warnings).toEqual([{ orderNumber: o.number, notPaid: 4_000_000 }]);
    // Водитель сохранён у клиента (R-159)
    const card = (await gm().get(`/api/clients/${clientId}`).expect(200)).body;
    expect(card.drivers.some((d: { fullName: string; vehiclePlate: string }) => d.fullName === TEST_DRIVER.name && d.vehiclePlate === TEST_DRIVER.plate)).toBe(true);
    // Позиция в накладной: изменить и отменить заказ нельзя, вторую накладную — нельзя
    await mgr().post(`/api/orders/${o.id}/cancel`).send({ reason: 'Передумал' }).expect(409);
    expect((await mgr().post('/api/waybills').send({ lineIds: [o.lines[0].id], driver: TEST_DRIVER })).body.code).toBe('IN_WAYBILL');
    // «Выдано» без отметки подписи не принимается; без оплаты — запрещено, ничего не списано
    await wh().post(`/api/waybills/${w.id}/issue`).send({}).expect(400);
    const blocked = await wh().post(`/api/waybills/${w.id}/issue`).send({ signedCopy: true }).expect(409);
    expect(blocked.body.code).toBe('NOT_PAID');
    expect(blocked.body.fields.orders).toContain(o.number);
    expect(await unitState(u1!)).toBe('reserved');
    expect((await mgr().get(`/api/waybills/${w.id}`).expect(200)).body.blocked.orders[0].orderNumber).toBe(o.number);
    expect((await mgr().get('/api/waybills/attention').expect(200)).body.blocked.some((x: { id: string }) => x.id === w.id)).toBe(true);
    await pay(clientId, 4_000_000);
    await wh().post(`/api/waybills/${w.id}/issue`).send({ signedCopy: true }).expect(204);
    const v = await order(o.id);
    expect(v.status).toBe('closed');
    expect(v.closedAt).not.toBeNull();
    expect(v.waybills).toEqual([expect.objectContaining({ id: w.id, status: 'issued' })]);
    expect(await unitState(u1!)).toBe('issued');
    const view = (await wh().get(`/api/waybills/${w.id}`).expect(200)).body;
    expect(view).toMatchObject({ status: 'issued', signedCopy: true, issuedBy: expect.stringContaining('warehouse'), total: 4_000_000, totalKg: '400.000' });
    // Повторное «Выдано» — второй выдачи нет
    await wh().post(`/api/waybills/${w.id}/issue`).send({ signedCopy: true }).expect(409);
    // Выданную накладную изменить или отменить нельзя
    await mgr().post(`/api/waybills/${w.id}/cancel`).send({ reason: 'Ошибка' }).expect(409);
    await expect(t.pool.query(`update waybills set driver_plate = 'X' where id = $1`, [w.id])).rejects.toThrow();
    await expect(t.pool.query(`delete from waybill_lines where waybill_id = $1`, [w.id])).rejects.toThrow();
    const { rows } = await t.pool.query(`select action from audit_log where object_id = $1 order by id`, [w.id]);
    expect(rows.map((r) => r.action)).toEqual(['waybill.created', 'waybill.blocked', 'waybill.issued']);
  });

  it('права: оформляют менеджер (свои), ГМ и владелец; «Выдано» — склад; оформивший сам не подтверждает (У9-21, У9-25)', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const units = await inStock(g, ['100.0', '100.0']);
    const clientId = await newClient();
    const o = await rolls(clientId, g, [units[0]!]);
    await pay(clientId, 1_000_000);
    for (const role of ['cashier', 'accountant', 'warehouse', 'cutter'] as const) {
      expect((await agents[role].post('/api/waybills').send({ lineIds: [o.lines[0].id], driver: TEST_DRIVER })).status, role).toBe(403);
    }
    // Чужой менеджер не видит и не оформляет
    const other = await loginAs(t.app, (await createUser(t.pool, 'manager')).login, PASSWORD);
    expect((await other.post('/api/waybills').send({ lineIds: [o.lines[0].id], driver: TEST_DRIVER })).status).toBe(404);
    // Временный заместитель — менеджер: свою накладную не подтверждает, чужую — подтверждает
    const deputy = await createUser(t.pool, 'manager');
    const d = await loginAs(t.app, deputy.login, PASSWORD);
    await t.pool.query(`update clients set responsible_manager_id = $1 where id = $2`, [deputy.id, clientId]);
    await agents.owner.post('/api/delegations').send({ userId: deputy.id, startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() }).expect(201);
    const own = (await d.post('/api/waybills').send({ lineIds: [o.lines[0].id], driver: TEST_DRIVER }).expect(201)).body;
    expect((await d.post(`/api/waybills/${own.id}/issue`).send({ signedCopy: true }).expect(403)).body.code).toBe('SELF_CONFIRM');
    await d.post(`/api/waybills/${own.id}/cancel`).send({ reason: 'Оформит ГМ' }).expect(204);
    const byGm = (await gm().post('/api/waybills').send({ lineIds: [o.lines[0].id], driver: TEST_DRIVER }).expect(201)).body;
    expect(byGm.number).not.toBe(own.number);
    await d.post(`/api/waybills/${byGm.id}/issue`).send({ signedCopy: true }).expect(204);
    // Отменённая накладная хранится с номером (пропусков нет)
    expect((await gm().get(`/api/waybills/${own.id}`).expect(200)).body).toMatchObject({ status: 'cancelled', cancelReason: 'Оформит ГМ' });
    const n = (x: string) => Number(x.slice(2));
    expect(n(byGm.number) - n(own.number)).toBe(1);
  });

  it('общая накладная на два заказа: блокируется целиком, если один не оплачен; без него — выдаётся (У9-18)', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [a, b] = await inStock(g, ['200.0', '300.0']);
    const clientId = await newClient();
    const o1 = await rolls(clientId, g, [a!]);
    const o2 = await rolls(clientId, g, [b!]);
    await pay(clientId, 2_000_000); // оплачен только первый (Ф8-9: самый старый)
    const w = (await mgr().post('/api/waybills').send({ lineIds: [o1.lines[0].id, o2.lines[0].id], driver: TEST_DRIVER }).expect(201)).body;
    const r = await wh().post(`/api/waybills/${w.id}/issue`).send({ signedCopy: true }).expect(409);
    expect(r.body.fields.orders).toContain(o2.number);
    expect(r.body.fields.orders).not.toContain(o1.number);
    expect(await unitState(a!)).toBe('reserved');
    expect((await order(o1.id)).status).toBe('ready');
    // Заказы разных клиентов в одной накладной — нельзя
    const other = await newClient();
    const [c] = await inStock(g, ['50.0']);
    const o3 = await rolls(other, g, [c!]);
    await mgr().post(`/api/waybills/${w.id}/cancel`).send({ reason: 'Без второго заказа' }).expect(204);
    await mgr().post('/api/waybills').send({ lineIds: [o1.lines[0].id, o3.lines[0].id], driver: TEST_DRIVER }).expect(400);
    expect((await issueByWaybill(mgr(), wh(), o1.id)).status).toBe(204);
    expect((await order(o1.id)).status).toBe('closed');
    expect((await order(o2.id)).status).toBe('ready');
  });

  it('«Вернуть менеджеру»: причина обязательна; «Нет товара» видит и ГМ; замена рулона — после отмены черновика (У9-19, У9-20)', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [a, b] = await inStock(g, ['250.0', '260.0']);
    const clientId = await newClient();
    const o = await rolls(clientId, g, [a!]);
    await pay(clientId, 2_500_000);
    const w = (await mgr().post('/api/waybills').send({ lineIds: [o.lines[0].id], driver: TEST_DRIVER }).expect(201)).body;
    await wh().post(`/api/orders/${o.id}/lines/${o.lines[0].id}/swap`).send({ fromUnitId: a, toUnitId: b }).expect(409);
    await mgr().post(`/api/waybills/${w.id}/return`).send({ kind: 'damaged' }).expect(403);
    await wh().post(`/api/waybills/${w.id}/return`).send({ kind: 'other' }).expect(400);
    await wh().post(`/api/waybills/${w.id}/return`).send({ kind: 'damaged', note: 'Повреждён край рулона' }).expect(204);
    // Возвращённую накладную склад не выдаёт
    await wh().post(`/api/waybills/${w.id}/issue`).send({ signedCopy: true }).expect(409);
    expect((await mgr().get('/api/waybills/attention')).body.returned.some((x: { id: string; kind: string }) => x.id === w.id && x.kind === 'damaged')).toBe(true);
    expect((await gm().get('/api/waybills/attention')).body.returned.some((x: { id: string }) => x.id === w.id)).toBe(true);
    await mgr().post(`/api/waybills/${w.id}/cancel`).send({ reason: 'Заменить рулон' }).expect(204);
    await wh().post(`/api/orders/${o.id}/lines/${o.lines[0].id}/swap`).send({ fromUnitId: a, toUnitId: b }).expect(204);
    const v = await order(o.id);
    expect(v.lines[0].sum).toBe(2_600_000);
    await pay(clientId, 100_000);
    expect((await issueByWaybill(mgr(), wh(), o.id)).status).toBe(204);
    expect(await unitState(b!)).toBe('issued');
    expect(await unitState(a!)).toBe('free');
    expect((await order(o.id)).events.map((e: { type: string }) => e.type)).toEqual(expect.arrayContaining(['waybill_created', 'waybill_returned', 'waybill_cancelled', 'unit_swapped', 'issued', 'closed']));
  });

  it('корректировка данных выданной накладной: оформляет менеджер, подтверждает ГМ, исходник не меняется (У9-7)', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [a] = await inStock(g, ['120.0']);
    const clientId = await newClient();
    const o = await rolls(clientId, g, [a!]);
    await pay(clientId, 1_200_000);
    const w = (await mgr().post('/api/waybills').send({ lineIds: [o.lines[0].id], driver: TEST_DRIVER }).expect(201)).body;
    await mgr().post(`/api/waybills/${w.id}/corrections`).send({ name: 'Другой', phone: '901111111', plate: '01B222CC', reason: 'Опечатка' }).expect(400);
    await wh().post(`/api/waybills/${w.id}/issue`).send({ signedCopy: true }).expect(204);
    const c = (await mgr().post(`/api/waybills/${w.id}/corrections`).send({ name: 'Тестовый Водитель', phone: '901234567', plate: '01 A 321 BC', reason: 'Опечатка в госномере' }).expect(201)).body;
    expect(c.number).toBe(`${w.number}-K1`);
    await mgr().post(`/api/waybills/${w.id}/corrections`).send({ name: 'X Y', phone: '901234567', plate: '01 A 999 BC', reason: 'Ещё одна' }).expect(409);
    await mgr().post(`/api/waybills/corrections/${c.id}/decide`).send({ approve: true }).expect(403);
    let v = (await gm().get(`/api/waybills/${w.id}`).expect(200)).body;
    expect(v.driver.plate).toBe('01 A 123 BC'); // до подтверждения не действует
    await gm().post(`/api/waybills/corrections/${c.id}/decide`).send({ approve: true, note: 'Верно' }).expect(204);
    v = (await gm().get(`/api/waybills/${w.id}`).expect(200)).body;
    expect(v.driver.plate).toBe('01 A 321 BC');
    expect(v.originalDriver.plate).toBe('01 A 123 BC');
    expect(v.corrections[0]).toMatchObject({ status: 'approved', decidedBy: expect.stringContaining('chief_manager') });
  });

  it('заказ в долг закрывается при полной выдаче; долг остаётся; оплата статус не меняет (У9-8)', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [a] = await inStock(g, ['100.0']);
    const clientId = await newClient();
    await gm().put(`/api/finance/clients/${clientId}/credit`).send({ limit: 5_000_000, days: 10 }).expect(204);
    const o = await rolls(clientId, g, [a!]);
    await mgr().post(`/api/orders/${o.id}/credit`).expect(200);
    expect((await issueByWaybill(mgr(), wh(), o.id)).status).toBe(204);
    let v = await order(o.id);
    expect(v.status).toBe('closed');
    expect(v.money).toMatchObject({ debt: 1_000_000, payState: 'debt' });
    expect(v.money.dueAt).not.toBeNull();
    await pay(clientId, 1_000_000);
    v = await order(o.id);
    expect(v.status).toBe('closed');
    expect(v.money.debt).toBe(0);
  });

  it('«Закрыть по факту»: без цеха и переплаты — менеджер сам; цех или переплата — решение ГМ; нарезанные листы — на склад (У9-22, У9-26)', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [a, b] = await inStock(g, ['100.0', '150.0']);
    const clientId = await newClient();
    // 1) Без цеха, без переплаты: менеджер закрывает сам, резерв снимается
    const o = await rolls(clientId, g, [a!, b!]);
    await pay(clientId, 1_000_000);
    expect((await issueByWaybill(mgr(), wh(), o.id, [o.lines[0].id])).status).toBe(204);
    expect((await order(o.id)).status).toBe('partially_issued');
    await mgr().post(`/api/orders/${o.id}/close`).send({ reason: '' }).expect(400);
    expect((await mgr().post(`/api/orders/${o.id}/close`).send({ reason: 'Клиенту больше не нужно' }).expect(201)).body.state).toBe('closed');
    let v = await order(o.id);
    expect(v).toMatchObject({ status: 'closed', total: 1_000_000, closeReason: 'Клиенту больше не нужно' });
    expect(v.lines.map((l: { state: string }) => l.state)).toEqual(['issued']);
    expect(await unitState(b!)).toBe('free');
    // 2) Переплата: клиент оплатил всё, забрал часть — только с подтверждения ГМ, переплата — аванс (Ф8-10)
    const [c, d] = await inStock(g, ['100.0', '100.0']);
    const client2 = await newClient();
    const o2 = await rolls(client2, g, [c!, d!]);
    await pay(client2, 2_000_000);
    expect((await issueByWaybill(mgr(), wh(), o2.id, [o2.lines[0].id])).status).toBe(204);
    expect((await mgr().post(`/api/orders/${o2.id}/close`).send({ reason: 'Отказ от второго рулона' }).expect(201)).body.state).toBe('requested');
    expect((await order(o2.id)).status).toBe('partially_issued');
    await mgr().post(`/api/orders/${o2.id}/close`).send({ reason: 'Повтор' }).expect(409);
    expect((await gm().get('/api/orders/attention')).body.approvals.some((x: { orderId: string; kind: string }) => x.orderId === o2.id && x.kind === 'close')).toBe(true);
    await mgr().post(`/api/orders/${o2.id}/close/decide`).send({ approve: true }).expect(403);
    await gm().post(`/api/orders/${o2.id}/close/decide`).send({ approve: true, note: 'Согласовано' }).expect(204);
    v = await order(o2.id);
    expect(v).toMatchObject({ status: 'closed', total: 1_000_000 });
    expect(v.money).toMatchObject({ paid: 1_000_000, left: 0 });
    expect((await cash().get(`/api/finance/clients/${client2}`).expect(200)).body.advance).toBe(1_000_000);
    // 3) Заказ прошёл цех: только ГМ; нарезанные невыданные листы — партией на склад
    const s = await pricedProduct(gm());
    const [roll] = await inStock(s, ['800.0']);
    const [r2] = await inStock(g, ['90.0']);
    const client3 = await newClient();
    const o3 = (await mgr().post('/api/orders').send({ clientId: client3, lines: [{ kind: 'rolls', ...g, unitIds: [r2] }, sheetsLine(s, 500, '62', '100')] }).expect(201)).body;
    await mgr().post(`/api/orders/${o3.id}/workshop`).expect(204);
    let v3 = await order(o3.id);
    const sl = v3.lines[1];
    await agents.cutter.post(`/api/stock/cutter/${roll}/take`).send({ lineIds: [sl.id] }).expect(204);
    await agents.cutter.post(`/api/stock/cutter/${roll}/remainder`).send({ remainderKg: '700' }).expect(200);
    await agents.cutter.post(`/api/orders/${o3.id}/lines/${sl.id}/fact`).send({ actualKg: String(Number(v3.lines[1].billedKg).toFixed(1)), actualSheets: 500 }).expect(200);
    await pay(client3, 900_000);
    expect((await issueByWaybill(mgr(), wh(), o3.id, [v3.lines[0].id])).status).toBe(204);
    expect((await mgr().post(`/api/orders/${o3.id}/close`).send({ reason: 'Листы не нужны' }).expect(201)).body.state).toBe('requested');
    await gm().post(`/api/orders/${o3.id}/close/decide`).send({ approve: true }).expect(204);
    v3 = await order(o3.id);
    expect(v3).toMatchObject({ status: 'closed', total: 900_000 });
    const batches = (await gm().get('/api/sheet-batches').expect(200)).body as Array<{ orderNumber: string; sheets: number }>;
    expect(batches.find((x) => x.orderNumber === v3.number)?.sheets).toBe(500);
    // Повторно закрыть нельзя
    await gm().post(`/api/orders/${o3.id}/close`).send({ reason: 'Ещё раз' }).expect(400);
  });

  it('печать накладной: PDF A4 на русском и узбекском', async () => {
    await setRequisites(gm());
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [a] = await inStock(g, ['80.0']);
    const clientId = await newClient();
    const o = await rolls(clientId, g, [a!]);
    const w = (await mgr().post('/api/waybills').send({ lineIds: [o.lines[0].id], driver: TEST_DRIVER }).expect(201)).body;
    for (const lang of ['ru', 'uz-Latn']) {
      const r = await mgr().get(`/api/waybills/${w.id}/pdf?lang=${lang}`).buffer(true).parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
      if (r.status === 503) return; // на компьютере нет браузера для печати — проверка пропущена
      expect(r.status).toBe(200);
      expect(r.headers['content-type']).toBe('application/pdf');
      expect((r.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    }
    await agents.cutter.get(`/api/waybills/${w.id}/pdf`).expect(404);
  }, 60_000);
});
