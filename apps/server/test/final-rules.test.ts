import { ROLES, type Role } from '@mars/shared';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addClient } from './clients-helpers';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { TEST_DRIVER, TEST_REQUISITES, pricedProduct, setRequisites } from './orders-helpers';

type G = { productId: string; formatId: string };

/**
 * Финальные доработки Этапа 1 (docs/22): права на запрос возврата, запрет самоподтверждения, обязательная
 * причина отказа, «ожидает выплаты» отдельно от «возвращено» (замечание №8), отмена подтверждения до выплаты,
 * обязательные реквизиты и запрет печати без них. Все данные и реквизиты — вымышленные, только тестовая база.
 */
describe('финальные доработки Этапа 1', () => {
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
    // Тестовая база: возвращаем вымышленные реквизиты, чтобы другие тесты печати не зависели от порядка.
    if (gm()) await setRequisites(gm());
    await t?.close();
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
  });

  const newClient = () => addClient(gm(), users.manager.id);
  const fin = (clientId: string, who: Agent = acc()) => who.get(`/api/finance/clients/${clientId}`).expect(200).then((r) => r.body);
  const pay = (clientId: string, amount: number) => cash().post('/api/finance/payments').send({ clientId, amount, method: 'cash', idempotencyKey: randomUUID() });
  const refund = (who: Agent, clientId: string, amount: number, method = 'cash') =>
    who.post('/api/finance/refunds').send({ clientId, amount, method, reason: 'Клиент просит вернуть аванс', idempotencyKey: randomUUID() });
  const decide = (who: Agent, id: string, approve: boolean, note: string | null = null) => who.post(`/api/finance/refunds/${id}/decide`).send({ approve, note });
  const audit = async (action: string, objectId: string) =>
    (await t.pool.query(`select reason, new_values from audit_log where action = $1 and object_id = $2 order by id`, [action, objectId])).rows;

  it('п. 3: запрос создают бухгалтер, менеджер и ГМ (и владелец — docs/23); кассир, склад — нет (API)', async () => {
    const clientId = await newClient();
    await pay(clientId, 1_000_000).expect(201);
    for (const who of [acc(), mgr(), gm()]) await refund(who, clientId, 100_000).expect(201);
    for (const who of [cash(), wh(), agents.cutter]) await refund(who, clientId, 100_000).expect(403);
    const f = await fin(clientId);
    expect(f.refunds).toHaveLength(3);
    expect(f.refunds.every((r: { status: string }) => r.status === 'requested')).toBe(true); // ни один не подтверждён сам
    expect(f).toMatchObject({ advance: 1_000_000, refundsPending: 300_000, refundsToPayTotal: 0 });
    // Право в карточке — для показа кнопки
    expect((await fin(clientId, owner())).can.requestRefund).toBe(true); // docs/23, п. 5
    expect((await fin(clientId, gm())).can.requestRefund).toBe(true);
    // Без суммы, способа или причины — нельзя
    await gm().post('/api/finance/refunds').send({ clientId, method: 'cash', reason: 'Причина', idempotencyKey: randomUUID() }).expect(400);
    await gm().post('/api/finance/refunds').send({ clientId, amount: 1_000, reason: 'Причина', idempotencyKey: randomUUID() }).expect(400);
    await gm().post('/api/finance/refunds').send({ clientId, amount: 1_000, method: 'cash', reason: ' ', idempotencyKey: randomUUID() }).expect(400);
    // Больше доступного (аванс 1 000 000, в запросах уже 300 000)
    await refund(gm(), clientId, 700_001).expect(400);
  });

  it('п. 4: свой запрос ГМ подтверждает только владелец; запросы бухгалтера и менеджера — ГМ или владелец', async () => {
    const clientId = await newClient();
    await pay(clientId, 3_000_000).expect(201);
    const own = (await refund(gm(), clientId, 1_000_000).expect(201)).body;
    const byAcc = (await refund(acc(), clientId, 1_000_000).expect(201)).body;
    const byMgr = (await refund(mgr(), clientId, 1_000_000).expect(201)).body;
    const self = await decide(gm(), own.id, true).expect(403);
    expect(self.body.message).toContain('владелец');
    expect((await fin(clientId)).refunds.find((r: { id: string }) => r.id === own.id)).toMatchObject({ status: 'requested', requestedById: users.chief_manager.id });
    await decide(owner(), own.id, true).expect(204);
    await decide(gm(), byAcc.id, true).expect(204);
    await decide(owner(), byMgr.id, true).expect(204);
    // Менеджер, бухгалтер, кассир решений не принимают
    const extra = (await refund(acc(), clientId, 0 + 1).expect(400)).body; // аванса больше нет
    expect(extra.code).toBe('VALIDATION');
    const rows = await audit('finance.refund_decided', own.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].new_values).toMatchObject({ approve: true });
  });

  it('п. 6: отказ без причины невозможен; причина видна в истории и журнале', async () => {
    const clientId = await newClient();
    await pay(clientId, 500_000).expect(201);
    const r = (await refund(mgr(), clientId, 500_000).expect(201)).body;
    await decide(gm(), r.id, false).expect(400);
    await decide(gm(), r.id, false, '  ').expect(400);
    await decide(gm(), r.id, false, 'Не по договору').expect(204);
    // Менеджер и бухгалтер видят причину отказа
    for (const who of [mgr(), acc()]) {
      expect((await fin(clientId, who)).refunds[0]).toMatchObject({ status: 'rejected', decisionNote: 'Не по договору' });
    }
    expect((await audit('finance.refund_decided', r.id))[0].reason).toBe('Не по договору');
    expect((await fin(clientId)).advance).toBe(500_000);
  });

  it('п. 1, №8: подтверждено → «ожидает выплаты»; выплата отдельно; «возвращено» — только выплаченное; отчёт', async () => {
    const clientId = await newClient();
    await pay(clientId, 6_383_500).expect(201);
    expect(await fin(clientId)).toMatchObject({ advance: 6_383_500, refundsToPayTotal: 0, refundedTotal: 0 });
    const r = (await refund(acc(), clientId, 1_000_000).expect(201)).body;
    await decide(gm(), r.id, true).expect(204);
    let f = await fin(clientId);
    expect(f).toMatchObject({ advance: 5_383_500, refundsToPayTotal: 1_000_000, refundedTotal: 0 });
    expect(f.refunds[0]).toMatchObject({ status: 'approved', paidAt: null });
    expect(f.refunds[0].decidedAt).not.toBeNull();
    // В отчёте «Возвращено клиентам» ещё 0 — денег не выдавали
    const rep = async () => (await owner().get(`/api/reports/payments?from=2000-01-01&to=2100-01-01&clientId=${clientId}`).expect(200)).body;
    expect((await rep()).summary.map((s: { value: number }) => s.value)).toEqual([6_383_500, 0, 0, 0]);
    // Выплату наличными отмечает кассир; два одновременных нажатия — одна выплата
    const both = await Promise.all([cash().post(`/api/finance/refunds/${r.id}/pay`).send({}), cash().post(`/api/finance/refunds/${r.id}/pay`).send({})]);
    expect(both.map((x) => x.status).sort()).toEqual([204, 409]);
    f = await fin(clientId);
    expect(f).toMatchObject({ advance: 5_383_500, refundsToPayTotal: 0, refundedTotal: 1_000_000 });
    expect(f.refunds[0].paidBy).toBeTruthy();
    expect(f.refunds[0].paidAt).not.toBeNull();
    expect((await rep()).summary.map((s: { value: number }) => s.value)).toEqual([6_383_500, 0, 1_000_000, 0]);
    expect(f.paidTotal - f.appliedTotal - f.refundsToPayTotal - f.refundedTotal).toBe(f.advance);
  });

  it('№8: отмена подтверждения до выплаты возвращает сумму в свободный аванс; повторно нельзя; в отчёт не попадает', async () => {
    const clientId = await newClient();
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    await pay(clientId, 2_000_000).expect(201);
    const r = (await refund(mgr(), clientId, 1_500_000).expect(201)).body;
    await decide(owner(), r.id, true).expect(204);
    expect(await fin(clientId)).toMatchObject({ advance: 500_000, refundsToPayTotal: 1_500_000 });
    // Подтверждённая сумма зарезервирована: новый заказ её не берёт
    const rc = await gm().post('/api/stock/receipts').send({ groups: [{ ...g, units: [{ weightKg: '100' }] }] }).expect(201);
    const units = (await wh().get(`/api/stock/receipts/${rc.body.id}`)).body.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await wh().post(`/api/stock/receipts/${rc.body.id}/confirm`).send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) }).expect(204);
    const o = (await mgr().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [units[0]!.id] }] }).expect(201)).body.id;
    expect((await gm().get(`/api/orders/${o}`).expect(200)).body.money).toMatchObject({ paid: 500_000, left: 500_000 });
    expect(await fin(clientId)).toMatchObject({ advance: 0, refundsToPayTotal: 1_500_000 });
    // Отмена подтверждения: только ГМ и владелец, с причиной
    await acc().post(`/api/finance/refunds/${r.id}/reverse`).send({ reason: 'Клиент передумал' }).expect(403);
    await gm().post(`/api/finance/refunds/${r.id}/reverse`).send({ reason: '' }).expect(400);
    await gm().post(`/api/finance/refunds/${r.id}/reverse`).send({ reason: 'Клиент передумал' }).expect(204);
    await owner().post(`/api/finance/refunds/${r.id}/reverse`).send({ reason: 'Ещё раз' }).expect(409);
    await cash().post(`/api/finance/refunds/${r.id}/pay`).send({}).expect(409); // выплатить отменённое нельзя
    // Деньги вернулись на счёт: сначала доплачивают заказ (Ф8-10), остаток — свободный аванс
    const f = await fin(clientId);
    expect(f).toMatchObject({ refundsToPayTotal: 0, refundedTotal: 0, advance: 1_000_000 });
    expect((await gm().get(`/api/orders/${o}`).expect(200)).body.money).toMatchObject({ paid: 1_000_000, left: 0 });
    expect(f.refunds[0]).toMatchObject({ status: 'reversed', paidAt: null, reverseReason: 'Клиент передумал' });
    const rep = (await owner().get(`/api/reports/payments?from=2000-01-01&to=2100-01-01&clientId=${clientId}`).expect(200)).body;
    expect(rep.summary.map((s: { value: number }) => s.value)).toEqual([2_000_000, 0, 0, 0]);
    const log = await audit('finance.refund_reversed', r.id);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ reason: 'Клиент передумал' });
    expect(log[0].new_values).toMatchObject({ paidBefore: false });
  });

  it('п. 5: обязательные реквизиты — без них печать запрещена (сервер); старый документ хранит свои реквизиты; логотип', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const rc = await gm().post('/api/stock/receipts').send({ groups: [{ ...g, units: [{ weightKg: '50' }, { weightKg: '60' }] }] }).expect(201);
    const units = (await wh().get(`/api/stock/receipts/${rc.body.id}`)).body.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await wh().post(`/api/stock/receipts/${rc.body.id}/confirm`).send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) }).expect(204);
    const clientId = await newClient();
    const order = async (unitId: string) => {
      const id = (await mgr().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [unitId] }] }).expect(201)).body.id;
      return (await gm().get(`/api/orders/${id}`).expect(200)).body;
    };
    // Реквизиты меняют только владелец и ГМ
    for (const who of [mgr(), acc(), cash()]) await who.put('/api/settings').send({ company: TEST_REQUISITES }).expect(403);
    // Заполнено не всё: нет ИНН, МФО и счёта
    await setRequisites(gm(), { ...TEST_REQUISITES, inn: '', mfo: '', account: '' });
    const o1 = await order(units[0]!.id);
    const inv1 = (await mgr().post('/api/invoices').send({ orderIds: [o1.id] }).expect(201)).body;
    const wb1 = (await mgr().post('/api/waybills').send({ lineIds: [o1.lines[0].id], driver: TEST_DRIVER }).expect(201)).body;
    expect((await mgr().get(`/api/invoices/${inv1.id}`).expect(200)).body.missingRequisites).toEqual(['inn', 'mfo', 'account']);
    expect((await mgr().get(`/api/waybills/${wb1.id}`).expect(200)).body.missingRequisites).toEqual(['inn', 'mfo', 'account']);
    for (const path of [`/api/invoices/${inv1.id}/pdf?lang=ru`, `/api/waybills/${wb1.id}/pdf?lang=uz-Latn`, `/api/waybills/${wb1.id}/pdf?html=1`]) {
      const r = await mgr().get(path).expect(409);
      expect(r.body.code).toBe('REQUISITES_MISSING');
      expect(r.body.message).toContain('ИНН');
      expect(r.body.message).toContain('МФО');
    }
    // Владелец заполняет — новые документы получают реквизиты сами, никто их не вводит повторно
    await owner().put('/api/settings').send({ company: TEST_REQUISITES }).expect(200);
    const o2 = await order(units[1]!.id);
    const inv2 = (await mgr().post('/api/invoices').send({ orderIds: [o2.id] }).expect(201)).body;
    const wb2 = (await mgr().post('/api/waybills').send({ lineIds: [o2.lines[0].id], driver: TEST_DRIVER }).expect(201)).body;
    expect((await mgr().get(`/api/invoices/${inv2.id}`).expect(200)).body.missingRequisites).toEqual([]);
    // Форма накладной: логотип и реквизиты на месте (RU и UZ)
    for (const lang of ['ru', 'uz-Latn']) {
      const html = (await mgr().get(`/api/waybills/${wb2.id}/pdf?html=1&lang=${lang}`).expect(200)).text;
      expect(html).toContain('<img src="data:image');
      expect(html).toContain(TEST_REQUISITES.name.replace(/[«»]/g, (c) => c));
      expect(html).toContain(TEST_REQUISITES.account);
    }
    // Ранее оформленный документ хранит реквизиты на дату оформления — печать по-прежнему запрещена
    expect((await mgr().get(`/api/invoices/${inv1.id}`).expect(200)).body.missingRequisites).toEqual(['inn', 'mfo', 'account']);
    await mgr().get(`/api/waybills/${wb1.id}/pdf?lang=ru`).expect(409);
    const { rows } = await t.pool.query(`select requisites from invoices where id = $1`, [inv1.id]);
    expect(rows[0].requisites.inn).toBe('');
    // Новые реквизиты — новые документы; старый документ не меняется
    await gm().put('/api/settings').send({ company: { ...TEST_REQUISITES, bank: 'Другой тестовый банк' } }).expect(200);
    const { rows: r2 } = await t.pool.query(`select requisites from invoices where id = $1`, [inv2.id]);
    expect(r2[0].requisites.bank).toBe(TEST_REQUISITES.bank);
  });
});
