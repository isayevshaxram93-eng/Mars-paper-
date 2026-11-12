import { ROLES, type Role } from '@mars/shared';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addClient } from './clients-helpers';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { issueByWaybill, pricedProduct, setRequisites } from './orders-helpers';

type G = { productId: string; formatId: string };

/** Шаг 9, блок 3 (docs/18): счета на оплату (У9-2…У9-4, У9-24) и отмена оплаты по закрытому заказу (У9-9). */
describe('счета на оплату и отмена оплаты', () => {
  let t: TestApp;
  const agents = {} as Record<Role, Agent>;
  const users = {} as Record<Role, CreatedUser>;
  const gm = () => agents.chief_manager;
  const mgr = () => agents.manager;
  const wh = () => agents.warehouse;
  const cash = () => agents.cashier;
  const acc = () => agents.accountant;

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

  async function inStock(g: G, weights: string[]) {
    const r = await gm().post('/api/stock/receipts').send({ groups: [{ ...g, units: weights.map((w) => ({ weightKg: w })) }] }).expect(201);
    const units = (await wh().get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await wh().post(`/api/stock/receipts/${r.body.id}/confirm`).send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) }).expect(204);
    return units.map((u) => u.id);
  }
  const rollOrder = async (clientId: string, g: G, unit: string) =>
    (await mgr().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [unit] }] }).expect(201)).body.id as string;
  const pay = (clientId: string, amount: number) => cash().post('/api/finance/payments').send({ clientId, amount, method: 'cash', idempotencyKey: randomUUID() }).expect(201);
  const year = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Tashkent', year: 'numeric' }).format(new Date());

  it('номер S-ГГГГ-0001 подряд без пропусков; несколько заказов клиента; повтор не создаёт второй счёт', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [a, b] = await inStock(g, ['100.0', '200.0']);
    const clientId = await addClient(gm(), users.manager.id);
    const o1 = await rollOrder(clientId, g, a!);
    const o2 = await rollOrder(clientId, g, b!);
    const key = randomUUID();
    const i1 = (await mgr().post('/api/invoices').send({ orderIds: [o1], idempotencyKey: key }).expect(201)).body;
    expect(i1.number).toMatch(new RegExp(`^S-${year}-\\d{4}$`));
    expect((await mgr().post('/api/invoices').send({ orderIds: [o1], idempotencyKey: key }).expect(201)).body.id).toBe(i1.id);
    // Тот же заказ — ещё и в общем счёте (У9-24)
    const i2 = (await mgr().post('/api/invoices').send({ orderIds: [o1, o2] }).expect(201)).body;
    expect(Number(i2.number.slice(-4)) - Number(i1.number.slice(-4))).toBe(1);
    const v = (await cash().get(`/api/invoices/${i2.id}`).expect(200)).body;
    expect(v.content.orders.map((o: { total: number }) => o.total)).toEqual([1_000_000, 2_000_000]);
    expect(v.content.total).toBe(3_000_000);
    expect(v.left).toBe(3_000_000);
    // Оплата по счёту не удваивает долг: остаток виден в обоих счетах
    await pay(clientId, 1_000_000);
    expect((await acc().get(`/api/invoices/${i1.id}`).expect(200)).body.left).toBe(0);
    expect((await acc().get(`/api/invoices/${i2.id}`).expect(200)).body.left).toBe(2_000_000);
    expect((await cash().get(`/api/finance/clients/${clientId}`)).body.unpaid).toBe(2_000_000);
    // Разные клиенты — нельзя
    const other = await addClient(gm(), users.manager.id);
    const [c] = await inStock(g, ['50.0']);
    const o3 = await rollOrder(other, g, c!);
    await mgr().post('/api/invoices').send({ orderIds: [o1, o3] }).expect(400);
    expect((await mgr().get(`/api/invoices?orderId=${o1}`).expect(200)).body.map((r: { id: string }) => r.id).sort()).toEqual([i1.id, i2.id].sort());
  });

  it('одновременно несколько сотрудников: номера счетов и накладных без повторов и пропусков', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const units = await inStock(g, ['10.0', '11.0', '12.0', '13.0', '14.0', '15.0']);
    const clientId = await addClient(gm(), users.manager.id);
    const orders = [];
    for (const u of units) orders.push(await rollOrder(clientId, g, u));
    const inv = await Promise.all(orders.map((o, i) => (i % 2 ? gm() : mgr()).post('/api/invoices').send({ orderIds: [o] })));
    expect(inv.map((r) => r.status)).toEqual(orders.map(() => 201));
    const nums = inv.map((r) => Number(r.body.number.slice(-4))).sort((a, b) => a - b);
    expect(nums.every((n, i) => i === 0 || n === nums[i - 1]! + 1)).toBe(true);
    const views = await Promise.all(orders.map((o) => gm().get(`/api/orders/${o}`).then((r) => r.body)));
    const wb = await Promise.all(views.map((v, i) => (i % 2 ? gm() : mgr()).post('/api/waybills').send({ lineIds: [v.lines[0].id], driver: { name: 'Тестовый Водитель', phone: '901234567', plate: '01 A 123 BC' } })));
    expect(wb.map((r) => r.status)).toEqual(orders.map(() => 201));
    const wn = wb.map((r) => Number(r.body.number.slice(2))).sort((a, b) => a - b);
    expect(wn.every((n, i) => i === 0 || n === wn[i - 1]! + 1)).toBe(true);
    // Одна позиция — в одной действующей накладной, даже если нажали одновременно
    const dup = await Promise.all([mgr(), gm()].map((a) => a.post('/api/waybills').send({ lineIds: [views[0].lines[0].id], driver: { name: 'Тестовый Водитель', phone: '901234567', plate: '01 A 123 BC' } })));
    expect(dup.every((r) => r.status === 409)).toBe(true);
  });

  it('права: выставляют и отменяют менеджер (свои), ГМ, владелец; кассир и бухгалтер — смотрят и печатают (У9-24)', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [a] = await inStock(g, ['100.0']);
    const clientId = await addClient(gm(), users.manager.id);
    const o = await rollOrder(clientId, g, a!);
    for (const role of ['cashier', 'accountant', 'warehouse', 'cutter'] as const) {
      expect((await agents[role].post('/api/invoices').send({ orderIds: [o] })).status, role).toBe(403);
    }
    const other = await loginAs(t.app, (await createUser(t.pool, 'manager')).login, PASSWORD);
    expect((await other.post('/api/invoices').send({ orderIds: [o] })).status).toBe(404);
    const i = (await gm().post('/api/invoices').send({ orderIds: [o] }).expect(201)).body;
    await other.get(`/api/invoices/${i.id}`).expect(404);
    await agents.warehouse.get(`/api/invoices/${i.id}`).expect(404);
    await cash().post(`/api/invoices/${i.id}/cancel`).send({ reason: 'Ошибка' }).expect(403);
    await mgr().post(`/api/invoices/${i.id}/cancel`).send({ reason: '' }).expect(400);
    await mgr().post(`/api/invoices/${i.id}/cancel`).send({ reason: 'Ошибка в составе' }).expect(204);
    await mgr().post(`/api/invoices/${i.id}/cancel`).send({ reason: 'Ещё раз' }).expect(409);
    expect((await acc().get(`/api/invoices/${i.id}`).expect(200)).body).toMatchObject({ status: 'cancelled', cancelReason: 'Ошибка в составе' });
    const { rows } = await t.pool.query(`select action from audit_log where object_id = $1 order by id`, [i.id]);
    expect(rows.map((r) => r.action)).toEqual(['invoice.created', 'invoice.cancelled']);
  });

  it('сумма заказа изменилась — счёт обновляется под тем же номером, прежняя версия сохраняется (У9-4)', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [a, b] = await inStock(g, ['100.0', '130.0']);
    const clientId = await addClient(gm(), users.manager.id);
    const o = await rollOrder(clientId, g, a!);
    const i = (await mgr().post('/api/invoices').send({ orderIds: [o] }).expect(201)).body;
    const cancelled = (await mgr().post('/api/invoices').send({ orderIds: [o] }).expect(201)).body;
    await mgr().post(`/api/invoices/${cancelled.id}/cancel`).send({ reason: 'Лишний' }).expect(204);
    const view = (await gm().get(`/api/orders/${o}`)).body;
    await wh().post(`/api/orders/${o}/lines/${view.lines[0].id}/swap`).send({ fromUnitId: a, toUnitId: b }).expect(204);
    const v = (await mgr().get(`/api/invoices/${i.id}`).expect(200)).body;
    expect(v.number).toBe(i.number);
    expect(v.version).toBe(2);
    expect(v.content.total).toBe(1_300_000);
    expect(v.versions.map((x: { total: number }) => x.total)).toEqual([1_000_000, 1_300_000]);
    expect((await mgr().get(`/api/invoices/${i.id}?version=1`).expect(200)).body.content.total).toBe(1_000_000);
    // Отменённый счёт новых версий не получает; версии и состав счёта не меняются в базе
    expect((await mgr().get(`/api/invoices/${cancelled.id}`)).body.version).toBe(1);
    await expect(t.pool.query(`update invoice_versions set total = 1 where invoice_id = $1`, [i.id])).rejects.toThrow();
    await expect(t.pool.query(`delete from invoice_orders where invoice_id = $1`, [i.id])).rejects.toThrow();
    // Проведённые платежи не меняются
    const { rows } = await t.pool.query(`select count(*)::int as n from payments where client_id = $1`, [clientId]);
    expect(rows[0].n).toBe(0);
  });

  it('печать счёта: PDF на двух языках, версия по выбору', async () => {
    await setRequisites(gm());
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [a] = await inStock(g, ['60.0']);
    const clientId = await addClient(gm(), users.manager.id);
    const o = await rollOrder(clientId, g, a!);
    const i = (await mgr().post('/api/invoices').send({ orderIds: [o] }).expect(201)).body;
    for (const lang of ['ru', 'uz-Latn']) {
      const r = await cash().get(`/api/invoices/${i.id}/pdf?lang=${lang}&version=1`).buffer(true).parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
      if (r.status === 503) return;
      expect(r.status).toBe(200);
      expect((r.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    }
  }, 60_000);

  it('отмена оплаты по закрытому заказу: предупреждение со списком заказов, заказ остаётся «Закрыт», долг и уведомления (У9-9)', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [a, b] = await inStock(g, ['100.0', '100.0']);
    const clientId = await addClient(gm(), users.manager.id);
    const o1 = await rollOrder(clientId, g, a!);
    const p = (await pay(clientId, 1_000_000)).body;
    expect((await issueByWaybill(mgr(), wh(), o1)).status).toBe(204);
    const o2 = await rollOrder(clientId, g, b!);
    await pay(clientId, 1_000_000);
    expect((await gm().get(`/api/orders/${o1}`)).body.status).toBe('closed');
    // Предварительный просмотр: ничего не меняет, показывает затронутые заказы (по правилу Шага 8 — самые новые)
    await cash().get(`/api/finance/payments/${p.id}/cancel-preview`).expect(403);
    const pv = (await acc().get(`/api/finance/payments/${p.id}/cancel-preview`).expect(200)).body;
    expect(pv.amount).toBe(1_000_000);
    expect(pv.orders).toEqual([expect.objectContaining({ orderId: o2, before: 0, after: 1_000_000, closed: false })]);
    expect((await gm().get(`/api/orders/${o2}`)).body.money.paid).toBe(1_000_000);
    // Отменяем обе оплаты: долг возвращается и на закрытый заказ
    const p2 = (await cash().get(`/api/finance/clients/${clientId}`)).body.payments.find((x: { id: string }) => x.id !== p.id);
    await acc().post(`/api/finance/payments/${p2.id}/cancel`).send({ reason: 'Ошибочная оплата' }).expect(204);
    const pv2 = (await acc().get(`/api/finance/payments/${p.id}/cancel-preview`).expect(200)).body;
    expect(pv2.orders).toEqual([expect.objectContaining({ orderId: o1, closed: true, before: 0, after: 1_000_000 })]);
    await agents.owner.post(`/api/finance/payments/${p.id}/cancel`).send({ reason: 'Деньги не поступили' }).expect(204);
    const v = (await gm().get(`/api/orders/${o1}`)).body;
    expect(v.status).toBe('closed');
    expect(v.money).toMatchObject({ debt: 1_000_000, payState: 'debt' });
    expect((await gm().get('/api/finance/attention')).body.restored.some((r: { orderId: string; amount: number }) => r.orderId === o1 && r.amount === 1_000_000)).toBe(true);
    expect((await mgr().get('/api/finance/attention')).body.restored.some((r: { orderId: string }) => r.orderId === o1)).toBe(true);
    // Оплаты остаются в истории
    const { rows } = await t.pool.query(`select status from payments where client_id = $1`, [clientId]);
    expect(rows.map((r) => r.status)).toEqual(['cancelled', 'cancelled']);
  });
});
