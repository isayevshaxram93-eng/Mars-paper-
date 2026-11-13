import { ROLES, sheetsWeightRaw, sumSheets, type Role } from '@mars/shared';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addClient } from './clients-helpers';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { issueByWaybill, pricedProduct, sheetsLine } from './orders-helpers';

type G = { productId: string; formatId: string };

/**
 * Шаг 8 «Финансы» (ТЗ 1.1, раздел 3.5; Ф8-1…Ф8-10) и правила Этапа 1 из docs/17 (готовые партии,
 * смешанные заказы, резка проданного рулона, дорезка). Все деньги и данные вымышленные.
 */
describe('финансы', () => {
  let t: TestApp;
  const agents = {} as Record<Role, Agent>;
  const users = {} as Record<Role, CreatedUser>;
  let manager2: Agent;
  const gm = () => agents.chief_manager;
  const mgr = () => agents.manager;
  const cash = () => agents.cashier;
  const acc = () => agents.accountant;
  const wh = () => agents.warehouse;
  const cut = () => agents.cutter;

  beforeAll(async () => {
    t = await createTestApp();
    await clearAttempts(t.pool);
    users.owner = await ensureOwner(t.pool);
    agents.owner = await loginAs(t.app, users.owner.login, users.owner.password);
    for (const role of ROLES.filter((r) => r !== 'owner')) {
      users[role] = await createUser(t.pool, role);
      agents[role] = await loginAs(t.app, users[role].login, PASSWORD);
    }
    manager2 = await loginAs(t.app, (await createUser(t.pool, 'manager')).login, PASSWORD);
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
  /** Заказ на один целый рулон: сумма = вес × 10 000 сум. */
  async function rollOrder(clientId: string, g: G, unitId: string) {
    const o = await mgr().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [unitId] }] }).expect(201);
    return o.body.id as string;
  }
  const order = (id: string) => gm().get(`/api/orders/${id}`).expect(200).then((r) => r.body);
  const fin = (clientId: string, who: Agent = cash()) => who.get(`/api/finance/clients/${clientId}`).expect(200).then((r) => r.body);
  const pay = (who: Agent, clientId: string, amount: number, method = 'cash', key = randomUUID()) =>
    who.post('/api/finance/payments').send({ clientId, amount, method, idempotencyKey: key });
  const money = async (id: string) => (await order(id)).money;
  async function issue(id: string, status: number, lineIds?: string[]) {
    // Выдача — по накладной (У9-5): оформляет ГМ, «Выдано» — склад.
    const r = await issueByWaybill(gm(), wh(), id, lineIds);
    expect(r.status, JSON.stringify(r.body)).toBe(status);
    return r;
  }
  async function ledgerOk(clientId: string) {
    // Ни один заказ не оплачен больше суммы; зачтено не больше, чем пришло денег.
    const { rows } = await t.pool.query(
      `select (select count(*)::int from orders o where o.client_id = $1 and
                 coalesce((select sum(amount) from payment_allocations a where a.order_id = o.id), 0) > case when o.status = 'cancelled' then 0 else o.total end) as over,
              coalesce((select sum(amount) from payments where client_id = $1 and status = 'posted'), 0)
              - coalesce((select sum(amount) from refunds where client_id = $1 and status in ('requested', 'approved', 'paid')), 0)
              - coalesce((select sum(amount) from payment_allocations where client_id = $1), 0) as free`,
      [clientId],
    );
    return rows[0].over === 0 && Number(rows[0].free) >= 0;
  }

  it('Ф8-9: оплата идёт в самые старые заказы; остаток — аванс; аванс сам уходит в новый заказ (Ф8-5)', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [r1, r2, r3] = await inStock(g, ['500', '800', '300']);
    const o1 = await rollOrder(clientId, g, r1!); // 5 000 000
    const o2 = await rollOrder(clientId, g, r2!); // 8 000 000
    const res = (await pay(cash(), clientId, 8_000_000).expect(201)).body;
    expect(res.number).toMatch(/^O-\d{6}$/);
    expect(res.applied.map((a: { amount: number }) => a.amount)).toEqual([5_000_000, 3_000_000]);
    expect(res.advance).toBe(0);
    expect(await money(o1)).toMatchObject({ paid: 5_000_000, left: 0, payState: 'paid' });
    expect(await money(o2)).toMatchObject({ paid: 3_000_000, left: 5_000_000, payState: 'prepaid' });
    // Все долги закрыты — остаток становится авансом
    expect((await pay(cash(), clientId, 6_000_000).expect(201)).body.advance).toBe(1_000_000);
    expect((await fin(clientId)).advance).toBe(1_000_000);
    // Новый заказ: аванс зачитывается сразу
    const o3 = await rollOrder(clientId, g, r3!); // 3 000 000
    expect(await money(o3)).toMatchObject({ paid: 1_000_000, left: 2_000_000 });
    const f = await fin(clientId);
    expect(f).toMatchObject({ advance: 0, unpaid: 2_000_000, debt: 0, paidTotal: 14_000_000 });
    expect((await order(o2)).events.some((e: { type: string; data: { amount: number } }) => e.type === 'paid' && e.data.amount === 3_000_000)).toBe(true);
    expect(await ledgerOk(clientId)).toBe(true);
  });

  it('полная оплата, частичная предоплата и несколько оплат одного заказа разными способами (№16, №18, Ф8-6)', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [r1] = await inStock(g, ['612.3']);
    const o = await rollOrder(clientId, g, r1!); // 6 123 000
    expect(await money(o)).toMatchObject({ total: 6_123_000, paid: 0, payState: 'unpaid', issueAllowed: false });
    await pay(cash(), clientId, 1_000_000, 'cash').expect(201);
    expect(await money(o)).toMatchObject({ paid: 1_000_000, left: 5_123_000, payState: 'prepaid' });
    await pay(cash(), clientId, 2_000_000, 'card').expect(201); // карта — кассир
    await pay(acc(), clientId, 3_000_000, 'bank').expect(201); // перечисление — бухгалтер
    await pay(acc(), clientId, 123_000, 'card').expect(201); // карта — и бухгалтер
    expect(await money(o)).toMatchObject({ paid: 6_123_000, left: 0, payState: 'paid', issueAllowed: true });
    // Кассир не проводит перечисление, бухгалтер — наличные (№19)
    await pay(cash(), clientId, 1, 'bank').expect(403);
    await pay(acc(), clientId, 1, 'cash').expect(403);
    // Отрицательные и нулевые суммы невозможны
    await pay(cash(), clientId, 0).expect(400);
    await pay(cash(), clientId, -5).expect(400);
    await pay(cash(), clientId, 1.5).expect(400);
    const day = (await cash().get('/api/finance/payments').expect(200)).body;
    expect(day.items.filter((p: { clientId: string }) => p.clientId === clientId)).toHaveLength(4);
    expect(day.byMethod.card).toBeGreaterThanOrEqual(2_123_000);
    await issue(o, 204);
    expect(await money(o)).toMatchObject({ payState: 'paid', debt: 0 });
  });

  it('перерасчёт после факта: доплата и переплата; переплата сама гасит старший долг, иначе — аванс (У-3, Ф8-10)', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 15_000 }, '100');
    const [roll, roll2, other] = await inStock(g, ['2600', '2600', '900']);
    const place = async () => {
      const o = await mgr().post('/api/orders').send({ clientId, lines: [sheetsLine(g, 5000, '100', '100')] }).expect(201);
      await mgr().post(`/api/orders/${o.body.id}/workshop`).expect(204);
      return { id: o.body.id as string, lineId: (await order(o.body.id)).lines[0].id as string };
    };
    const sum = (n: number) => sumSheets(sheetsWeightRaw('100', '100', 230, n), 15_000);
    const a = await place();
    const b = await place();
    await pay(cash(), clientId, sum(5000) * 2).expect(201); // оба заказа оплачены полностью
    // Заказ А: изготовлено 5080 — доплата
    await cut().post(`/api/stock/cutter/${roll}/take`).send({ lineIds: [a.lineId] }).expect(204);
    await cut().post(`/api/orders/${a.id}/lines/${a.lineId}/fact`).send({ actualKg: '1168.4', actualSheets: 5080 }).expect(200);
    expect(await money(a.id)).toMatchObject({ total: sum(5080), paid: sum(5000), left: sum(5080) - sum(5000) });
    // Заказ Б (младший): изготовлено 4920 — переплата идёт на доплату старшего заказа А
    await cut().post(`/api/stock/cutter/${roll2}/take`).send({ lineIds: [b.lineId] }).expect(204);
    await cut().post(`/api/orders/${b.id}/lines/${b.lineId}/fact`).send({ actualKg: '1131.6', actualSheets: 4920 }).expect(200);
    const over = sum(5000) - sum(4920);
    const extra = sum(5080) - sum(5000);
    expect(await money(b.id)).toMatchObject({ total: sum(4920), paid: sum(4920), left: 0 });
    expect(await money(a.id)).toMatchObject({ paid: sum(5000) + Math.min(over, extra), left: Math.max(0, extra - over) });
    const f = await fin(clientId);
    expect(f.advance).toBe(Math.max(0, over - extra));
    const bv = await order(b.id);
    expect(bv.events.some((e: { type: string }) => e.type === 'money_returned')).toBe(true);
    // Новый заказ рулоном получает остаток аванса сам
    const c = await rollOrder(clientId, g, other!);
    expect((await money(c)).paid).toBe(Math.max(0, over - extra));
    expect(await ledgerOk(clientId)).toBe(true);
  });

  it('возврат аванса: запрос менеджера → решение ГМ → выплата кассира; больше аванса — нельзя (Р-08, замечание приёмки №1)', async () => {
    const clientId = await newClient();
    await pay(cash(), clientId, 1_000_000).expect(201); // долгов нет — весь платёж аванс
    const req = (k = randomUUID(), amount = 1_000_000, method = 'cash') =>
      mgr().post('/api/finance/refunds').send({ clientId, amount, method, reason: 'Клиент просит вернуть аванс', idempotencyKey: k });
    await req(randomUUID(), 1_500_000).expect(400);
    // Способ возврата обязателен
    await mgr().post('/api/finance/refunds').send({ clientId, amount: 1_000, reason: 'Без способа', idempotencyKey: randomUUID() }).expect(400);
    const key = randomUUID();
    const r = (await req(key).expect(201)).body;
    expect(r.number).toMatch(/^V-\d{6}$/);
    expect((await req(key).expect(201)).body.id).toBe(r.id); // повторное нажатие — тот же запрос
    expect((await fin(clientId)).advance).toBe(1_000_000); // до подтверждения аванс не уменьшается
    expect((await fin(clientId)).refundsPending).toBe(1_000_000);
    await req().expect(400); // второй запрос тех же денег невозможен
    await cash().post(`/api/finance/refunds/${r.id}/pay`).send({}).expect(409); // ещё не подтверждён
    await mgr().post(`/api/finance/refunds/${r.id}/decide`).send({ approve: true }).expect(403);
    await gm().post(`/api/finance/refunds/${r.id}/decide`).send({ approve: true, note: 'Да' }).expect(204);
    expect((await fin(clientId)).advance).toBe(0); // после подтверждения аванс уменьшен
    await acc().post(`/api/finance/refunds/${r.id}/pay`).send({}).expect(403); // наличные выплачивает кассир
    const [x, y] = await Promise.all([cash().post(`/api/finance/refunds/${r.id}/pay`).send({}), cash().post(`/api/finance/refunds/${r.id}/pay`).send({})]);
    expect([x.status, y.status].sort()).toEqual([204, 409]);
    const f = await fin(clientId);
    expect(f.refunds[0]).toMatchObject({ status: 'paid', amount: 1_000_000, method: 'cash' });
    expect(f.advance).toBe(0);
    // Отклонённый возврат: аванс не менялся
    await pay(cash(), clientId, 500_000).expect(201);
    const r2 = (await req(randomUUID(), 500_000).expect(201)).body;
    await gm().post(`/api/finance/refunds/${r2.id}/decide`).send({ approve: false, note: 'Нет оснований для возврата' }).expect(204);
    expect((await fin(clientId)).advance).toBe(500_000);
    expect(await ledgerOk(clientId)).toBe(true);
  });

  it('кредитный лимит: по умолчанию 0; в пределах лимита — сам, сверх — ГМ; долг при выдаче и срок; просрочка (Ф8-1…Ф8-4, №53)', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [r1, r2, r3, r4] = await inStock(g, ['500', '800', '300', '200']);
    const o1 = await rollOrder(clientId, g, r1!); // 5 000 000
    // Без оплаты выдача запрещена (Ф8-2)
    const res = await issue(o1, 409);
    expect(res.body.code).toBe('NOT_PAID');
    // Лимит 0: «В долг» — запрос главному менеджеру
    expect((await mgr().post(`/api/orders/${o1}/credit`).expect(200)).body).toEqual({ credit: 'requested' });
    expect((await gm().get('/api/finance/attention')).body.creditRequests.some((c: { orderId: string }) => c.orderId === o1)).toBe(true);
    await mgr().post(`/api/orders/${o1}/credit/decide`).send({ approve: true, days: 10 }).expect(403);
    await gm().post(`/api/orders/${o1}/credit/decide`).send({ approve: true, days: 10, note: 'Постоянный клиент' }).expect(204);
    await issue(o1, 204);
    const m1 = await money(o1);
    expect(m1).toMatchObject({ debt: 5_000_000, payState: 'debt', overdue: false });
    expect((new Date(m1.dueAt).getTime() - Date.now()) / 86_400_000).toBeGreaterThan(9.9);
    // Лимит устанавливают владелец и главный менеджер
    await mgr().put(`/api/finance/clients/${clientId}/credit`).send({ limit: 20_000_000, days: 7 }).expect(403);
    await cash().put(`/api/finance/clients/${clientId}/credit`).send({ limit: 20_000_000, days: 7 }).expect(403);
    await agents.owner.put(`/api/finance/clients/${clientId}/credit`).send({ limit: 14_000_000, days: 7 }).expect(204);
    // В пределах лимита (5 + 8 ≤ 14 млн) — сразу
    const o2 = await rollOrder(clientId, g, r2!);
    expect((await mgr().post(`/api/orders/${o2}/credit`).expect(200)).body).toEqual({ credit: 'approved' });
    await issue(o2, 204);
    expect((await fin(clientId)).creditUsed).toBe(13_000_000);
    // Сверх лимита (13 + 3 > 14) — запрос главному менеджеру
    const o3 = await rollOrder(clientId, g, r3!);
    expect((await mgr().post(`/api/orders/${o3}/credit`).expect(200)).body).toEqual({ credit: 'requested' });
    await issue(o3, 409);
    // Просроченный долг: новый долг только с разрешения ГМ, предоплата разрешена (№53)
    await t.pool.query(`update orders set due_at = now() - interval '1 day' where id = $1`, [o1]);
    await gm().post(`/api/orders/${o3}/credit/decide`).send({ approve: false, note: 'Сначала оплата' }).expect(204);
    await pay(cash(), clientId, 1_000_000).expect(201); // гасит самый старый долг
    const o4 = await rollOrder(clientId, g, r4!); // 2 000 000, в пределах лимита по сумме
    expect((await mgr().post(`/api/orders/${o4}/credit`).expect(200)).body).toEqual({ credit: 'requested' });
    // Ранее разрешённый в пределах лимита долг при просрочке тоже не даёт выдать
    expect((await money(o1)).overdue).toBe(true);
    const att = (await gm().get('/api/finance/attention')).body;
    expect(att.overdue.some((x: { orderId: string }) => x.orderId === o1)).toBe(true);
    const mineAtt = (await mgr().get('/api/finance/attention')).body;
    expect(mineAtt.overdue.some((x: { orderId: string }) => x.orderId === o1)).toBe(true);
    expect((await fin(clientId)).overdueDebt).toBe(4_000_000);
    expect(await ledgerOk(clientId)).toBe(true);
  });

  it('двойное проведение: повторное нажатие и одновременная отправка с одним ключом — одна оплата', async () => {
    const clientId = await newClient();
    const key = randomUUID();
    const res = await Promise.all([pay(cash(), clientId, 700_000, 'cash', key), pay(cash(), clientId, 700_000, 'cash', key), pay(cash(), clientId, 700_000, 'cash', key)]);
    expect(res.every((r) => r.status === 201)).toBe(true);
    expect(new Set(res.map((r) => r.body.id)).size).toBe(1);
    const { rows } = await t.pool.query(`select count(*)::int as n, sum(amount)::bigint as s from payments where client_id = $1`, [clientId]);
    expect(rows[0]).toMatchObject({ n: 1, s: '700000' });
  });

  it('одновременные оплаты кассира и бухгалтера одному клиенту: деньги сходятся до сума', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const units = await inStock(g, ['100', '120', '130', '140']);
    const ids = [];
    for (const u of units) ids.push(await rollOrder(clientId, g, u)); // 1,0 + 1,2 + 1,3 + 1,4 = 4,9 млн
    const res = await Promise.all([
      pay(cash(), clientId, 1_500_000, 'cash'),
      pay(acc(), clientId, 1_700_000, 'bank'),
      pay(cash(), clientId, 900_000, 'card'),
      pay(acc(), clientId, 1_300_000, 'card'),
    ]);
    expect(res.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    const f = await fin(clientId);
    expect(f.unpaid).toBe(0);
    expect(f.advance).toBe(5_400_000 - 4_900_000);
    const paid = (await Promise.all(ids.map(money))).map((m) => m.paid);
    expect(paid).toEqual([1_000_000, 1_200_000, 1_300_000, 1_400_000]);
    expect(await ledgerOk(clientId)).toBe(true);
  });

  it('ошибка во время операции: ничего не записывается; оплату нельзя переписать или удалить', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [u] = await inStock(g, ['100']);
    const o = await rollOrder(clientId, g, u!);
    // Сбой базы в середине проводки (после записи оплаты, на зачёте) — откатывается вся операция
    await t.pool.query(`
      create or replace function test_fail_alloc() returns trigger language plpgsql as $$
      begin if new.client_id = '${clientId}' then raise exception 'test failure'; end if; return new; end $$`);
    await t.pool.query(`create trigger test_fail_alloc before insert on payment_allocations for each row execute function test_fail_alloc()`);
    try {
      await pay(cash(), clientId, 500_000).expect(500);
    } finally {
      await t.pool.query(`drop trigger test_fail_alloc on payment_allocations`);
      await t.pool.query(`drop function test_fail_alloc()`);
    }
    const { rows } = await t.pool.query(`select count(*)::int as n from payments where client_id = $1`, [clientId]);
    expect(rows[0].n).toBe(0);
    expect((await money(o)).paid).toBe(0);
    await pay(cash(), randomUUID(), 1000).expect(404); // клиента нет
    const p = (await pay(cash(), clientId, 500_000).expect(201)).body;
    await expect(t.pool.query(`update payments set amount = 1 where id = $1`, [p.id])).rejects.toThrow(/нельзя изменить/);
    await expect(t.pool.query(`delete from payments where id = $1`, [p.id])).rejects.toThrow();
    await expect(t.pool.query(`update payment_allocations set amount = 1 where client_id = $1`, [clientId])).rejects.toThrow();
    await expect(t.pool.query(`delete from payment_allocations where client_id = $1`, [clientId])).rejects.toThrow();
  });

  it('отмена оплаты: бухгалтер и владелец, с причиной; зачёт снимается с новых заказов; история сохраняется (Ф8-7)', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [u1, u2] = await inStock(g, ['100', '200']);
    const o1 = await rollOrder(clientId, g, u1!);
    const o2 = await rollOrder(clientId, g, u2!);
    const p1 = (await pay(cash(), clientId, 1_000_000).expect(201)).body;
    const p2 = (await pay(cash(), clientId, 2_000_000).expect(201)).body;
    expect((await money(o2)).paid).toBe(2_000_000);
    await cash().post(`/api/finance/payments/${p2.id}/cancel`).send({ reason: 'Ошибка' }).expect(403);
    await mgr().post(`/api/finance/payments/${p2.id}/cancel`).send({ reason: 'Ошибка' }).expect(403);
    await gm().post(`/api/finance/payments/${p2.id}/cancel`).send({ reason: 'Ошибка' }).expect(403);
    await acc().post(`/api/finance/payments/${p2.id}/cancel`).send({ reason: '' }).expect(400);
    const [x, y] = await Promise.all([
      acc().post(`/api/finance/payments/${p2.id}/cancel`).send({ reason: 'Ошибочно внесена дважды' }),
      agents.owner.post(`/api/finance/payments/${p2.id}/cancel`).send({ reason: 'Ошибочно внесена дважды' }),
    ]);
    expect([x.status, y.status].sort()).toEqual([204, 409]);
    expect(await money(o1)).toMatchObject({ paid: 1_000_000 });
    expect(await money(o2)).toMatchObject({ paid: 0, payState: 'unpaid' });
    const f = await fin(clientId);
    expect(f.payments.find((p: { id: string }) => p.id === p2.id)).toMatchObject({ status: 'cancelled', cancelReason: 'Ошибочно внесена дважды' });
    await agents.owner.post(`/api/finance/payments/${p1.id}/cancel`).send({ reason: 'Проверка владельцем' }).expect(204);
    expect(await money(o1)).toMatchObject({ paid: 0 });
    const ev = (await order(o2)).events.map((e: { type: string }) => e.type);
    expect(ev).toEqual(expect.arrayContaining(['paid', 'money_returned']));
    const { rows } = await t.pool.query(`select action from audit_log where object_id = $1 order by id`, [p2.id]);
    expect(rows.map((r) => r.action)).toEqual(['finance.payment_received', 'finance.payment_cancelled']);
    expect(await ledgerOk(clientId)).toBe(true);
  });

  const SEE: Record<Role, { day: boolean; receive: boolean; cancel: boolean }> = {
    owner: { day: true, receive: false, cancel: true },
    chief_manager: { day: true, receive: false, cancel: false },
    manager: { day: false, receive: false, cancel: false },
    cashier: { day: true, receive: true, cancel: false },
    accountant: { day: true, receive: true, cancel: true },
    warehouse: { day: false, receive: false, cancel: false },
    cutter: { day: false, receive: false, cancel: false },
  };
  it.each(ROLES)('%s: финансовые права проверяются на сервере (раздел 8 ТЗ, Ф8-6, Ф8-7)', async (role) => {
    const clientId = await newClient();
    const a = agents[role];
    const s = SEE[role];
    expect((await a.get('/api/finance/payments')).status).toBe(s.day ? 200 : 403);
    const p = await pay(a, clientId, 1000, 'card');
    expect(p.status).toBe(s.receive ? 201 : 403);
    const own = (await pay(cash(), clientId, 1000).expect(201)).body;
    expect((await a.post(`/api/finance/payments/${own.id}/cancel`).send({ reason: 'Проверка прав' })).status).toBe(s.cancel ? 204 : 403);
    // Деньги клиента: менеджер — только своего клиента
    const seen = (await a.get(`/api/finance/clients/${clientId}`)).status;
    expect(seen).toBe(role === 'warehouse' || role === 'cutter' ? 404 : 200);
  });

  it('менеджер видит деньги только своих клиентов', async () => {
    const clientId = await newClient();
    await mgr().get(`/api/finance/clients/${clientId}`).expect(200);
    await manager2.get(`/api/finance/clients/${clientId}`).expect(404);
    await manager2.get('/api/finance/clients?q=a').expect(403);
  });

  // ---------- Этап 1 по решениям 7 ноября: готовые партии, смешанный заказ, резка рулона, дорезка ----------

  const SIZE = '100';
  const sheetSum = (n: number, price = 15_000) => sumSheets(sheetsWeightRaw(SIZE, SIZE, 230, n), price);
  /** Партия готовых листов: клиент отказался от лишних (Л-6, Л-7). */
  async function makeBatch(g: G, clientId: string, extra: number) {
    const [roll] = await inStock(g, ['400']);
    const o = await mgr().post('/api/orders').send({ clientId, lines: [sheetsLine(g, 1000, SIZE, SIZE)] }).expect(201);
    await mgr().post(`/api/orders/${o.body.id}/workshop`).expect(204);
    const lineId = (await order(o.body.id)).lines[0].id;
    await cut().post(`/api/stock/cutter/${roll}/take`).send({ lineIds: [lineId] }).expect(204);
    const made = 1000 + extra;
    const kg = (Math.round(0.23 * made * 10) / 10).toFixed(1); // точный теоретический вес (ВР-9)
    await cut().post(`/api/orders/${o.body.id}/lines/${lineId}/fact`).send({ actualKg: kg, actualSheets: made }).expect(200);
    await mgr().post(`/api/orders/${o.body.id}/lines/${lineId}/agree-count`).send({ accept: 'ordered', note: 'Клиенту нужно 1000' }).expect(204);
    await cut().post(`/api/stock/cutter/${roll}/remainder`).send({ remainderKg: '100' }).expect(200);
    const list = (await wh().get(`/api/sheet-batches?productId=${g.productId}&w=${SIZE}&l=${SIZE}`).expect(200)).body;
    return list.find((b: { orderNumber: string; sheets: number }) => b.sheets === extra && b.orderNumber === (list.find((x: { sheets: number }) => x.sheets === extra) ?? {}).orderNumber).id as string;
  }

  it('готовые партии: только целиком, можно объединять; по текущей цене с резкой, вес к оплате — целые кг (ВР-12); одну партию дважды не продать (Л-8, Л-9, решения 1, 14)', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 15_000 }, SIZE);
    const a = await makeBatch(g, clientId, 200);
    const b = await makeBatch(g, clientId, 150);
    // Клиенту нужно 150, партия 200 — продаётся только вся партия
    await mgr().post('/api/orders').send({ clientId, lines: [{ ...sheetsLine(g, 150, SIZE, SIZE), batchIds: [a] }] }).expect(400);
    // Две целые партии: 200 + 150 = 350, цех не нужен
    const client2 = await newClientOf2();
    const [x, y] = await Promise.all([
      mgr().post('/api/orders').send({ clientId, lines: [{ ...sheetsLine(g, 350, SIZE, SIZE), batchIds: [a, b] }] }),
      manager2.post('/api/orders').send({ clientId: client2, lines: [{ ...sheetsLine(g, 200, SIZE, SIZE), batchIds: [a] }] }),
    ]);
    expect([x.status, y.status].sort()).toEqual([201, 409]);
    const won = x.status === 201 ? x : y;
    const v = await order(won.body.id);
    if (x.status === 201) {
      expect(v.status).toBe('ready');
      expect(v.lines[0]).toMatchObject({ batchSheets: 350, billedSheets: 350, factState: 'ok', sum: sheetSum(350), reservedKg: '0.0' });
      expect(v.lines[0].batches.map((q: { sheets: number }) => q.sheets).sort()).toEqual([150, 200]);
    }
    // Отмена заказа возвращает партии на склад
    await gm().post(`/api/orders/${won.body.id}/cancel`).send({ reason: 'Клиент передумал' }).expect(204);
    const left = (await wh().get(`/api/sheet-batches?productId=${g.productId}&w=${SIZE}&l=${SIZE}`)).body.map((q: { id: string }) => q.id);
    expect(left).toEqual(expect.arrayContaining([a, b]));
  });

  async function newClientOf2() {
    const { rows } = await t.pool.query(`select id from users where role = 'manager' order by created_at desc limit 1`);
    return addClient(gm(), rows[0].id);
  }

  it('смешанный заказ: 200 со склада + резка 300; сделано 310 → к оплате 510; выдача только целиком (Л-8, решения 2, 4, 10)', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 15_000 }, SIZE);
    const a = await makeBatch(g, clientId, 200);
    const [roll, lam] = await inStock(g, ['300', '250']);
    const o = (await mgr().post('/api/orders').send({ clientId, lines: [{ ...sheetsLine(g, 500, SIZE, SIZE), batchIds: [a] }, { kind: 'rolls', ...g, unitIds: [lam] }] }).expect(201)).body.id;
    let v = await order(o);
    // Резерв бумаги — только на 300 листов резки, по теоретическому весу (решение 3): 300 × 0,23 = 69 кг
    expect(v.lines[0]).toMatchObject({ batchSheets: 200, reservedKg: '69.0', sum: sheetSum(500) });
    await mgr().post(`/api/orders/${o}/workshop`).expect(204);
    await cut().post(`/api/stock/cutter/${roll}/take`).send({ lineIds: [v.lines[0].id] }).expect(204);
    await cut().post(`/api/orders/${o}/lines/${v.lines[0].id}/fact`).send({ actualKg: '71.3', actualSheets: 310 }).expect(200);
    v = await order(o);
    expect(v.lines[0]).toMatchObject({ factState: 'ok', billedSheets: 510, sum: sheetSum(510) });
    expect(v.status).toBe('ready');
    await cut().post(`/api/stock/cutter/${roll}/remainder`).send({ remainderKg: '228' }).expect(200);
    await pay(cash(), clientId, (await fin(clientId)).unpaid).expect(201);
    // Частичная отгрузка смешанного заказа запрещена
    await issue(o, 400, [v.lines[1].id]);
    await issue(o, 204);
    const { rows } = await t.pool.query(`select status from sheet_batches where id = $1`, [a]);
    expect(rows[0].status).toBe('sold');
    await mgr().post('/api/orders').send({ clientId, lines: [{ ...sheetsLine(g, 200, SIZE, SIZE), batchIds: [a] }] }).expect(409);
  });

  it('резка целого рулона для одного клиента: к оплате 100 % веса рулона по цене с резкой (Л-2, ВР-6; решение владельца 9 ноября №4)', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [roll] = await inStock(g, ['800']);
    const o = (await mgr().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [roll], sheetWidthCm: '62', sheetLengthCm: '100' }] }).expect(201)).body.id;
    let v = await order(o);
    expect(v.status).toBe('placed');
    expect(v.lines[0]).toMatchObject({ weightKg: '800.0', sum: 8_000_000, factState: 'none' });
    await mgr().post(`/api/orders/${o}/workshop`).expect(204);
    const view = (await cut().get('/api/stock/cutter')).body;
    expect(view.rollCuts.find((r: { orderId: string }) => r.orderId === o)).toMatchObject({ units: [{ weightKg: '800.0' }] });
    // Листы после резки весят 794 кг — к оплате всё равно 800 кг
    await cut().post(`/api/orders/${o}/lines/${v.lines[0].id}/fact`).send({ actualKg: '794', actualSheets: 5568 }).expect(200);
    v = await order(o);
    expect(v.status).toBe('ready');
    expect(v.lines[0]).toMatchObject({ actualKg: '794.0', sum: 8_000_000 });
    expect(v.total).toBe(8_000_000);
    await pay(acc(), clientId, 8_000_000, 'bank').expect(201);
    await issue(o, 204);
    expect((await gm().get(`/api/stock/units/${roll}`)).body).toMatchObject({ state: 'issued' });
  });

  it('недостача больше порога: «дорезать» в том же заказе; итог по всему изготовленному (решение 9)', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 15_000 }, SIZE);
    const [r1, r2] = await inStock(g, ['1300', '400']);
    const o = (await mgr().post('/api/orders').send({ clientId, lines: [sheetsLine(g, 5000, SIZE, SIZE)] }).expect(201)).body.id;
    await mgr().post(`/api/orders/${o}/workshop`).expect(204);
    const lineId = (await order(o)).lines[0].id;
    await cut().post(`/api/stock/cutter/${r1}/take`).send({ lineIds: [lineId] }).expect(204);
    await cut().post(`/api/orders/${o}/lines/${lineId}/fact`).send({ actualKg: '1104', actualSheets: 4800 }).expect(200);
    await cut().post(`/api/stock/cutter/${r1}/remainder`).send({ remainderKg: '190' }).expect(200);
    await mgr().post(`/api/orders/${o}/lines/${lineId}/agree-count`).send({ accept: 'recut', note: 'Клиент ждёт ещё 200 листов' }).expect(204);
    let v = await order(o);
    expect(v.lines[0]).toMatchObject({ factState: 'none', madeBefore: 4800 });
    expect(v.status).toBe('in_workshop');
    // Резчик дорезает 200 листов из другого рулона и вводит только новые
    await cut().post(`/api/stock/cutter/${r2}/take`).send({ lineIds: [lineId] }).expect(204);
    await cut().post(`/api/orders/${o}/lines/${lineId}/fact`).send({ actualKg: '46', actualSheets: 200 }).expect(200);
    v = await order(o);
    expect(v.lines[0]).toMatchObject({ factState: 'ok', actualSheets: 5000, billedSheets: 5000, sum: sheetSum(5000) });
    expect(v.status).toBe('ready');
  });

  // ---------- Экран резчика: сколько нарезать (замечание по Z-000006) ----------

  type CutLine = { lineId: string; sheets: number; batchSheets: number; batches: string | null; madeBefore: number; toCut: number };
  const cutterLine = async (lineId: string, where: 'groups' | 'mine' | 'facts'): Promise<CutLine | undefined> => {
    const view = (await cut().get('/api/stock/cutter').expect(200)).body;
    const all: CutLine[] =
      where === 'groups' ? view.groups.flatMap((x: { orders: CutLine[] }) => x.orders) : where === 'mine' ? view.mine.flatMap((x: { lines: CutLine[] }) => x.lines) : view.facts;
    return all.find((l) => l.lineId === lineId);
  };

  it('смешанный заказ 500 = 150 готовых + 350 резки: резчик везде видит «нарезать 350»; сдал 350 — к оплате 500 без согласования', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 15_000 }, SIZE);
    const batch = await makeBatch(g, clientId, 150);
    const [roll] = await inStock(g, ['400']);
    const o = (await mgr().post('/api/orders').send({ clientId, lines: [{ ...sheetsLine(g, 500, SIZE, SIZE), batchIds: [batch] }] }).expect(201)).body.id;
    let v = await order(o);
    const lineId = v.lines[0].id as string;
    // Резерв бумаги — только на 350 листов резки (не меняется): 350 × 0,23 = 80,5 кг
    expect(v.lines[0]).toMatchObject({ batchSheets: 150, reservedKg: '80.5', sum: sheetSum(500) });
    await mgr().post(`/api/orders/${o}/workshop`).expect(204);
    // При выборе заказа и рулона
    const pick = await cutterLine(lineId, 'groups');
    expect(pick).toMatchObject({ sheets: 500, batchSheets: 150, madeBefore: 0, toCut: 350 });
    expect(pick!.batches).toMatch(/^G-\d{6}$/);
    await cut().post(`/api/stock/cutter/${roll}/take`).send({ lineIds: [lineId] }).expect(204);
    // После взятия рулона и в форме сдачи листов
    expect(await cutterLine(lineId, 'mine')).toMatchObject({ sheets: 500, batchSheets: 150, toCut: 350 });
    expect(await cutterLine(lineId, 'facts')).toMatchObject({ sheets: 500, batchSheets: 150, toCut: 350 });
    // Резчик вводит только новые листы: 350 → всего 500, к оплате заказанное, согласование не нужно
    await cut().post(`/api/orders/${o}/lines/${lineId}/fact`).send({ actualKg: '80.5', actualSheets: 350 }).expect(200);
    v = await order(o);
    // actualSheets — изготовлено резкой; к оплате — вместе с готовыми со склада
    expect(v.lines[0]).toMatchObject({ factState: 'ok', actualSheets: 350, billedSheets: 500, sum: sheetSum(500) });
    expect(v.status).toBe('ready');
  });

  it('резчик сдал 500 вместо 350 при партии 150: отклонение 150 больше допуска ±100 — согласование с клиентом, сумма не меняется (Л-6)', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 15_000 }, SIZE);
    const batch = await makeBatch(g, clientId, 150);
    const [roll] = await inStock(g, ['400']);
    const o = (await mgr().post('/api/orders').send({ clientId, lines: [{ ...sheetsLine(g, 500, SIZE, SIZE), batchIds: [batch] }] }).expect(201)).body.id;
    const lineId = (await order(o)).lines[0].id as string;
    await mgr().post(`/api/orders/${o}/workshop`).expect(204);
    await cut().post(`/api/stock/cutter/${roll}/take`).send({ lineIds: [lineId] }).expect(204);
    await cut().post(`/api/orders/${o}/lines/${lineId}/fact`).send({ actualKg: '115.0', actualSheets: 500 }).expect(200);
    const v = await order(o);
    // 150 готовых + 500 нарезанных = 650 при заказанных 500
    expect(v.lines[0]).toMatchObject({ factState: 'count_agree', actualSheets: 500, sum: sheetSum(500) });
    expect(v.status).toBe('in_workshop');
  });

  it('допуск ±100 не изменился: партия 150, нарезать 350, сдано 420 → 570, в допуске — к оплате 570 без согласования (поэтому экран предупреждает резчика)', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 15_000 }, SIZE);
    const batch = await makeBatch(g, clientId, 150);
    const [roll] = await inStock(g, ['400']);
    const o = (await mgr().post('/api/orders').send({ clientId, lines: [{ ...sheetsLine(g, 500, SIZE, SIZE), batchIds: [batch] }] }).expect(201)).body.id;
    const lineId = (await order(o)).lines[0].id as string;
    await mgr().post(`/api/orders/${o}/workshop`).expect(204);
    expect(await cutterLine(lineId, 'groups')).toMatchObject({ toCut: 350, batchSheets: 150 });
    await cut().post(`/api/stock/cutter/${roll}/take`).send({ lineIds: [lineId] }).expect(204);
    await cut().post(`/api/orders/${o}/lines/${lineId}/fact`).send({ actualKg: '96.6', actualSheets: 420 }).expect(200);
    expect((await order(o)).lines[0]).toMatchObject({ factState: 'ok', billedSheets: 570, sum: sheetSum(570) });
  });

  it('повторная сдача (дорезка): после 4 800 из 5 000 резчик видит «нарезать 200» и «уже нарезано 4 800»', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 15_000 }, SIZE);
    const [r1, r2] = await inStock(g, ['1300', '400']);
    const o = (await mgr().post('/api/orders').send({ clientId, lines: [sheetsLine(g, 5000, SIZE, SIZE)] }).expect(201)).body.id;
    await mgr().post(`/api/orders/${o}/workshop`).expect(204);
    const lineId = (await order(o)).lines[0].id as string;
    // Обычный заказ без готовых листов: нарезать всё
    expect(await cutterLine(lineId, 'groups')).toMatchObject({ sheets: 5000, batchSheets: 0, madeBefore: 0, toCut: 5000, batches: null });
    await cut().post(`/api/stock/cutter/${r1}/take`).send({ lineIds: [lineId] }).expect(204);
    await cut().post(`/api/orders/${o}/lines/${lineId}/fact`).send({ actualKg: '1104', actualSheets: 4800 }).expect(200);
    await cut().post(`/api/stock/cutter/${r1}/remainder`).send({ remainderKg: '190' }).expect(200);
    await mgr().post(`/api/orders/${o}/lines/${lineId}/agree-count`).send({ accept: 'recut', note: 'Клиент ждёт ещё 200 листов' }).expect(204);
    expect(await cutterLine(lineId, 'groups')).toMatchObject({ sheets: 5000, madeBefore: 4800, toCut: 200 });
    await cut().post(`/api/stock/cutter/${r2}/take`).send({ lineIds: [lineId] }).expect(204);
    expect(await cutterLine(lineId, 'facts')).toMatchObject({ madeBefore: 4800, toCut: 200 });
    await cut().post(`/api/orders/${o}/lines/${lineId}/fact`).send({ actualKg: '46', actualSheets: 200 }).expect(200);
    expect((await order(o)).lines[0]).toMatchObject({ factState: 'ok', actualSheets: 5000, billedSheets: 5000 });
  });
});
