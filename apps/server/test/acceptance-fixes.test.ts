import { ROLES, type Role } from '@mars/shared';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addClient } from './clients-helpers';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { issueByWaybill, pricedProduct } from './orders-helpers';

type G = { productId: string; formatId: string };

/**
 * Замечания приёмочного тестирования Этапа 1 (12 ноября 2026): возврат аванса (№1), последняя покупка (№2),
 * способы оплаты и права (№4), показатели оплат и авансов (№5). Все данные вымышленные.
 */
describe('замечания приёмки', () => {
  let t: TestApp;
  const agents = {} as Record<Role, Agent>;
  const users = {} as Record<Role, CreatedUser>;
  const gm = () => agents.chief_manager;
  const owner = () => agents.owner;
  const mgr = () => agents.manager;
  const cash = () => agents.cashier;
  const acc = () => agents.accountant;
  const wh = () => agents.warehouse;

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
  /** Заказ на целый рулон: сумма = вес × цена. */
  async function rollOrder(clientId: string, g: G, unitId: string) {
    const o = await mgr().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [unitId] }] }).expect(201);
    return o.body.id as string;
  }
  const order = (id: string) => gm().get(`/api/orders/${id}`).expect(200).then((r) => r.body);
  const fin = (clientId: string, who: Agent = acc()) => who.get(`/api/finance/clients/${clientId}`).expect(200).then((r) => r.body);
  const pay = (who: Agent, clientId: string, amount: number, method = 'cash') =>
    who.post('/api/finance/payments').send({ clientId, amount, method, idempotencyKey: randomUUID() });
  const refund = (who: Agent, clientId: string, amount: number, method = 'cash', key = randomUUID()) =>
    who.post('/api/finance/refunds').send({ clientId, amount, method, reason: 'Клиент просит вернуть остаток аванса', idempotencyKey: key });
  // Причина отказа обязательна (docs/22): при отказе передаём причину.
  const decide = (who: Agent, id: string, approve: boolean, note: string | null = approve ? null : 'Клиент отказался от возврата') =>
    who.post(`/api/finance/refunds/${id}/decide`).send({ approve, note });
  async function issue(id: string) {
    const r = await issueByWaybill(gm(), wh(), id);
    expect(r.status, JSON.stringify(r.body)).toBe(204);
  }
  /** Получено − зачтено − ожидает выплаты − выплачено = свободный аванс; ни один заказ не оплачен больше суммы. */
  async function ledgerOk(clientId: string) {
    const f = await fin(clientId);
    const { rows } = await t.pool.query(
      `select count(*)::int as over from orders o where o.client_id = $1 and
         coalesce((select sum(amount) from payment_allocations a where a.order_id = o.id), 0) > case when o.status = 'cancelled' then 0 else o.total end`,
      [clientId],
    );
    return rows[0].over === 0 && f.advance >= 0 && f.paidTotal - f.appliedTotal - f.refundsToPayTotal - f.refundedTotal === f.advance;
  }
  const audit = async (action: string, objectId: string) =>
    (await t.pool.query(`select count(*)::int as n from audit_log where action = $1 and object_id = $2`, [action, objectId])).rows[0].n as number;

  /**
   * Пример из замечаний: оплаты 2 000 000 + 3 355 000 за первый заказ 5 355 000, затем 10 000 000;
   * второй заказ 3 616 500 берётся из аванса автоматически; аванс 6 383 500; возврат 1 000 000 → 5 383 500; долг 0.
   */
  it('№1, №5: пример приёмки — аванс 6 383 500, бухгалтер просит вернуть 1 000 000, ГМ подтверждает → 5 383 500, долг 0', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_500 });
    const [u1, u2] = await inStock(g, ['510', '344.4']);
    const z1 = await rollOrder(clientId, g, u1!); // 510 × 10 500 = 5 355 000
    expect((await order(z1)).total).toBe(5_355_000);
    await pay(cash(), clientId, 2_000_000).expect(201);
    await pay(cash(), clientId, 3_355_000).expect(201);
    await issue(z1);
    expect((await pay(cash(), clientId, 10_000_000).expect(201)).body.advance).toBe(10_000_000);
    // Новый заказ: аванс зачитывается сам, без нового поступления денег (п. 7)
    const z3 = await rollOrder(clientId, g, u2!); // 344,4 × 10 500 = 3 616 200
    const z3total = (await order(z3)).total as number;
    expect((await order(z3)).money).toMatchObject({ paid: z3total, left: 0, payState: 'paid' });
    // Выдача полностью оплаченного из аванса заказа (п. 8) и долги после выдачи (п. 9)
    await issue(z3);
    const advance = 10_000_000 - z3total;
    let f = await fin(clientId);
    expect(f).toMatchObject({ debt: 0, unpaid: 0, paidTotal: 15_355_000, appliedTotal: 5_355_000 + z3total, refundedTotal: 0, advance });
    // Использование аванса не увеличивает полученные деньги в отчёте «Оплаты» (№5)
    const rep = (await owner().get(`/api/reports/payments?from=2000-01-01&to=2100-01-01&clientId=${clientId}`).expect(200)).body;
    expect(rep.summary[0].value).toBe(15_355_000);

    // Бухгалтер создаёт запрос (п. 2), до подтверждения аванс не меняется (п. 4)
    const r = (await refund(acc(), clientId, 1_000_000, 'bank').expect(201)).body;
    expect(r.number).toMatch(/^V-\d{6}$/);
    f = await fin(clientId);
    expect(f).toMatchObject({ advance, refundsPending: 1_000_000 });
    expect(f.refunds[0]).toMatchObject({ number: r.number, status: 'requested', method: 'bank', amount: 1_000_000 });
    // Подтверждают только ГМ или владелец (п. 3)
    await decide(acc(), r.id, true).expect(403);
    await decide(cash(), r.id, true).expect(403);
    await decide(mgr(), r.id, true).expect(403);
    await decide(owner(), r.id, true).expect(204);
    f = await fin(clientId);
    // Замечание №8: подтверждено — свободный аванс уменьшен, сумма ждёт выплаты, «возвращено» ещё 0
    expect(f).toMatchObject({ advance: advance - 1_000_000, debt: 0, refundsToPayTotal: 1_000_000, refundedTotal: 0, refundsPending: 0, paidTotal: 15_355_000 });
    // Оплаченные заказы и прежние платежи не изменились (п. 15)
    expect((await order(z1)).money).toMatchObject({ paid: 5_355_000, debt: 0 });
    expect((await order(z3)).money).toMatchObject({ paid: z3total, debt: 0 });
    expect(f.payments.every((p: { status: string }) => p.status === 'posted')).toBe(true);
    // Повторное подтверждение — отказ, двойного списания нет (п. 13)
    await decide(gm(), r.id, true).expect(409);
    expect((await fin(clientId)).advance).toBe(advance - 1_000_000);
    // Перечисление выплачивает бухгалтер, не кассир
    await cash().post(`/api/finance/refunds/${r.id}/pay`).send({}).expect(403);
    await acc().post(`/api/finance/refunds/${r.id}/pay`).send({}).expect(204);
    await acc().post(`/api/finance/refunds/${r.id}/pay`).send({}).expect(409);
    expect(await fin(clientId)).toMatchObject({ advance: advance - 1_000_000, refundsToPayTotal: 0, refundedTotal: 1_000_000 });
    // Журнал (п. 10)
    expect(await audit('finance.refund_requested', r.id)).toBe(1);
    expect(await audit('finance.refund_decided', r.id)).toBe(1);
    expect(await audit('finance.refund_paid', r.id)).toBe(1);
    // Отчёт: возврат отдельно от поступлений (п. 11)
    const rep2 = (await owner().get(`/api/reports/payments?from=2000-01-01&to=2100-01-01&clientId=${clientId}`).expect(200)).body;
    expect(rep2.summary.map((s: { value: number }) => s.value)).toEqual([15_355_000, 0, 1_000_000, 0]);
    expect(rep2.sections.find((s: { key: string }) => s.key === 'refunds').rows[0]).toMatchObject({ number: r.number, amount: 1_000_000 });
    expect(await ledgerOk(clientId)).toBe(true);
  });

  it('№1: полный возврат, отказ, больше аванса — нельзя, одновременные запросы и подтверждения', async () => {
    const clientId = await newClient();
    await pay(cash(), clientId, 3_000_000).expect(201);
    // Больше доступного аванса (п. 7)
    const big = await refund(mgr(), clientId, 3_000_001).expect(400);
    expect(big.body.message).toContain('3');
    // Причина обязательна (п. 5), способ обязателен (п. 6)
    await mgr().post('/api/finance/refunds').send({ clientId, amount: 1_000, method: 'cash', reason: '', idempotencyKey: randomUUID() }).expect(400);
    await mgr().post('/api/finance/refunds').send({ clientId, amount: 1_000, reason: 'Причина', idempotencyKey: randomUUID() }).expect(400);
    // Одновременные запросы на весь аванс: проходит только один (п. 6)
    const both = await Promise.all([refund(mgr(), clientId, 2_000_000), refund(acc(), clientId, 2_000_000)]);
    expect(both.map((x) => x.status).sort()).toEqual([201, 400]);
    const first = both.find((x) => x.status === 201)!.body;
    // Отказ (п. 3): аванс не меняется
    await decide(gm(), first.id, false).expect(204);
    expect((await fin(clientId)).advance).toBe(3_000_000);
    expect((await fin(clientId)).refunds[0]).toMatchObject({ status: 'rejected' });
    await decide(gm(), first.id, true).expect(409); // решение уже принято
    // Полный возврат (п. 1): одновременные подтверждения — одно проходит
    const full = (await refund(mgr(), clientId, 3_000_000, 'cash').expect(201)).body;
    const dd = await Promise.all([decide(gm(), full.id, true), decide(owner(), full.id, true)]);
    expect(dd.map((x) => x.status).sort()).toEqual([204, 409]);
    const f = await fin(clientId);
    expect(f).toMatchObject({ advance: 0, refundsToPayTotal: 3_000_000, refundedTotal: 0, debt: 0 });
    // Аванса больше нет — новый запрос невозможен
    await refund(mgr(), clientId, 1).expect(400);
    expect(await ledgerOk(clientId)).toBe(true);
  });

  it('№1: аванс ушёл в новый заказ до подтверждения — подтвердить нельзя; свой запрос ГМ подтверждает только владелец', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [u] = await inStock(g, ['150']);
    await pay(cash(), clientId, 2_000_000).expect(201);
    const r = (await refund(acc(), clientId, 1_000_000).expect(201)).body;
    // До подтверждения деньги не держатся: новый заказ 1 500 000 берёт их из аванса автоматически
    const o = await rollOrder(clientId, g, u!);
    expect((await order(o)).money).toMatchObject({ paid: 1_500_000, left: 0 });
    expect((await fin(clientId)).advance).toBe(500_000);
    const no = await decide(gm(), r.id, true).expect(400);
    expect(no.body.code).toBe('VALIDATION');
    expect((await fin(clientId)).refunds[0]).toMatchObject({ status: 'requested' });
    await decide(gm(), r.id, false).expect(204);
    // Запрос ГМ ждёт решения; сам ГМ его не подтверждает (docs/22, п. 4)
    const own = (await refund(gm(), clientId, 500_000, 'card').expect(201)).body;
    expect((await fin(clientId)).refunds.find((x: { id: string }) => x.id === own.id)).toMatchObject({ status: 'requested' });
    expect((await fin(clientId)).advance).toBe(500_000);
    await decide(gm(), own.id, true).expect(403);
    await decide(owner(), own.id, true).expect(204);
    expect((await fin(clientId)).advance).toBe(0);
    // Карту выплачивает кассир или бухгалтер
    await cash().post(`/api/finance/refunds/${own.id}/pay`).send({}).expect(204);
    expect(await ledgerOk(clientId)).toBe(true);
  });

  it('№1, п. 14: ошибочный возврат исправляется обратной операцией; история остаётся; деньги гасят долг', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [u] = await inStock(g, ['100']);
    await pay(cash(), clientId, 1_000_000).expect(201);
    const r = (await refund(mgr(), clientId, 1_000_000).expect(201)).body;
    await decide(gm(), r.id, true).expect(204);
    await cash().post(`/api/finance/refunds/${r.id}/pay`).send({}).expect(204);
    // Заказ в долг 1 000 000 и выдача — долг 1 000 000
    const o = await rollOrder(clientId, g, u!);
    await gm().put(`/api/finance/clients/${clientId}/credit`).send({ limit: 5_000_000, days: 10 }).expect(204);
    await mgr().post(`/api/orders/${o}/credit`).expect(200);
    await issue(o);
    expect((await fin(clientId)).debt).toBe(1_000_000);
    // Исправляют только ГМ и владелец, с причиной
    await mgr().post(`/api/finance/refunds/${r.id}/reverse`).send({ reason: 'Ошибка' }).expect(403);
    await acc().post(`/api/finance/refunds/${r.id}/reverse`).send({ reason: 'Ошибка' }).expect(403);
    await gm().post(`/api/finance/refunds/${r.id}/reverse`).send({ reason: '' }).expect(400);
    const both = await Promise.all([
      gm().post(`/api/finance/refunds/${r.id}/reverse`).send({ reason: 'Деньги клиенту не выдавались' }),
      owner().post(`/api/finance/refunds/${r.id}/reverse`).send({ reason: 'Деньги клиенту не выдавались' }),
    ]);
    expect(both.map((x) => x.status).sort()).toEqual([204, 409]);
    const f = await fin(clientId);
    // Деньги снова на счёте клиента и по Ф8-10 сначала гасят долг
    expect(f).toMatchObject({ debt: 0, advance: 0, refundedTotal: 0, paidTotal: 1_000_000 });
    expect(f.refunds[0]).toMatchObject({ status: 'reversed', reverseReason: 'Деньги клиенту не выдавались', method: 'cash' });
    expect(f.refunds[0].paidAt).not.toBeNull(); // история выплаты сохранена
    expect(await audit('finance.refund_reversed', r.id)).toBe(1);
    // Отчёт: исправление — отдельной строкой, не как поступление
    const rep = (await owner().get(`/api/reports/payments?from=2000-01-01&to=2100-01-01&clientId=${clientId}`).expect(200)).body;
    expect(rep.summary.map((s: { value: number }) => s.value)).toEqual([1_000_000, 0, 0, 1_000_000]);
    expect(rep.sections.find((s: { key: string }) => s.key === 'reversals').rows[0]).toMatchObject({ number: r.number, amount: 1_000_000 });
    // Удалить возврат нельзя (база)
    await expect(t.pool.query(`delete from refunds where id = $1`, [r.id])).rejects.toThrow();
    expect(await ledgerOk(clientId)).toBe(true);
  });

  it('№10: полное и частичное погашение долга после выдачи', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [u] = await inStock(g, ['300']);
    const o = await rollOrder(clientId, g, u!); // 3 000 000
    await gm().put(`/api/finance/clients/${clientId}/credit`).send({ limit: 5_000_000, days: 10 }).expect(204);
    await mgr().post(`/api/orders/${o}/credit`).expect(200);
    await issue(o);
    expect((await fin(clientId)).debt).toBe(3_000_000);
    await pay(cash(), clientId, 1_000_000).expect(201);
    expect((await fin(clientId)).debt).toBe(2_000_000);
    await pay(acc(), clientId, 2_500_000, 'bank').expect(201);
    expect(await fin(clientId)).toMatchObject({ debt: 0, advance: 500_000, paidTotal: 3_500_000, appliedTotal: 3_000_000 });
    expect(await ledgerOk(clientId)).toBe(true);
  });

  it('№4: способы оплаты по правам — кассир: наличные и карта; бухгалтер: перечисление и карта; через API иначе нельзя', async () => {
    const clientId = await newClient();
    await pay(cash(), clientId, 1_000, 'bank').expect(403);
    await pay(acc(), clientId, 1_000, 'cash').expect(403);
    for (const who of [mgr(), gm(), owner(), wh()]) await pay(who, clientId, 1_000, 'cash').expect(403);
    await pay(cash(), clientId, 1_000, 'cash').expect(201);
    await pay(cash(), clientId, 2_000, 'card').expect(201);
    await pay(acc(), clientId, 3_000, 'bank').expect(201);
    await pay(acc(), clientId, 4_000, 'card').expect(201);
    expect((await fin(clientId, cash())).can.receive).toEqual(['cash', 'card']);
    expect((await fin(clientId, acc())).can.receive).toEqual(['bank', 'card']);
    // Все способы — в отчёте «Оплаты»
    const rep = (await owner().get(`/api/reports/payments?from=2000-01-01&to=2100-01-01&clientId=${clientId}`).expect(200)).body;
    const m = rep.sections.find((s: { key: string }) => s.key === 'methods').rows as Array<{ id: string; amount: number }>;
    expect(Object.fromEntries(m.map((x) => [x.id, x.amount]))).toEqual({ cash: 1_000, bank: 3_000, card: 6_000 });
    expect(rep.summary[0].value).toBe(10_000);
  });

  it('№2: последняя покупка — дата фактической выдачи; созданные и отменённые заказы не считаются', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [u1, u2, u3] = await inStock(g, ['100', '120', '130']);
    const last = async (who: Agent) => {
      const list = (await who.get(`/api/clients?limit=200`).expect(200)).body.rows as Array<{ id: string; lastPurchaseAt: string | null }>;
      const row = list.find((x) => x.id === clientId)!;
      const card = (await who.get(`/api/clients/${clientId}`).expect(200)).body;
      expect(card.lastPurchaseAt).toBe(row.lastPurchaseAt);
      return row.lastPurchaseAt;
    };
    const o1 = await rollOrder(clientId, g, u1!);
    expect(await last(gm())).toBeNull(); // создан, не выдан
    const o2 = await rollOrder(clientId, g, u2!);
    await mgr().post(`/api/orders/${o2}/cancel`).send({ reason: 'Клиент передумал' }).expect(204);
    expect(await last(gm())).toBeNull(); // отменён
    await pay(cash(), clientId, 1_000_000).expect(201);
    await issue(o1);
    const first = await last(gm());
    expect(first).not.toBeNull();
    const { rows } = await t.pool.query(`select max(issued_at) as at from order_lines where order_id = $1`, [o1]);
    expect(first).toBe(rows[0].at.toISOString());
    // Все роли с доступом к клиентам видят одну и ту же дату
    expect(await last(owner())).toBe(first);
    expect(await last(mgr())).toBe(first);
    // Новая выдача — дата обновляется сама
    const o3 = await rollOrder(clientId, g, u3!);
    await pay(cash(), clientId, 1_300_000).expect(201);
    await issue(o3);
    const second = await last(gm());
    expect(new Date(second!).getTime()).toBeGreaterThan(new Date(first!).getTime());
  });
});
