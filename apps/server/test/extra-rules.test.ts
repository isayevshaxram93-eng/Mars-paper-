import { ROLES, type Role } from '@mars/shared';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { invoiceHtml } from '../src/documents/templates';
import { PdfService } from '../src/documents/pdf.service';
import { addClient } from './clients-helpers';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { TEST_DRIVER, TEST_REQUISITES, pricedProduct, setRequisites } from './orders-helpers';

/**
 * Дополнительные доработки Этапа 1 (docs/23): дополнительные реквизиты и проверка формата, отмена своего
 * запроса главным менеджером, возврат аванса владельцем (сам создаёт и одобряет, выплату отмечает другой).
 * Все данные и реквизиты — вымышленные, только тестовая база.
 */
describe('дополнительные доработки Этапа 1', () => {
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
  const cancel = (who: Agent, id: string, reason: string) => who.post(`/api/finance/refunds/${id}/cancel`).send({ reason });
  const payout = (who: Agent, id: string) => who.post(`/api/finance/refunds/${id}/pay`).send({});
  const audit = async (action: string, objectId: string) =>
    (await t.pool.query(`select actor_id, reason, new_values from audit_log where action = $1 and object_id = $2 order by id`, [action, objectId])).rows;

  it('п. 5: владелец создаёт запрос, сам одобряет; выплату отмечает кассир, не владелец; повторов нет', async () => {
    const clientId = await newClient();
    await pay(clientId, 2_000_000).expect(201);
    const r = (await refund(owner(), clientId, 800_000, 'cash').expect(201)).body;
    expect((await fin(clientId)).refunds[0]).toMatchObject({ status: 'requested', requestedById: users.owner.id, method: 'cash' });
    // Одобряет свой запрос сам; повторное и одновременное одобрение — одно
    const both = await Promise.all([decide(owner(), r.id, true), decide(owner(), r.id, true)]);
    expect(both.map((x) => x.status).sort()).toEqual([204, 409]);
    expect(await fin(clientId)).toMatchObject({ advance: 1_200_000, refundsToPayTotal: 800_000, refundedTotal: 0 });
    // Владелец выплату не отмечает
    await payout(owner(), r.id).expect(403);
    // Наличные — кассир; бухгалтер наличными не выплачивает
    await payout(acc(), r.id).expect(403);
    const paid = await Promise.all([payout(cash(), r.id), payout(cash(), r.id)]);
    expect(paid.map((x) => x.status).sort()).toEqual([204, 409]);
    const f = await fin(clientId);
    expect(f).toMatchObject({ advance: 1_200_000, refundsToPayTotal: 0, refundedTotal: 800_000 });
    expect(f.refunds[0]).toMatchObject({ status: 'paid', decidedById: users.owner.id });
    expect(f.paidTotal - f.appliedTotal - f.refundsToPayTotal - f.refundedTotal).toBe(f.advance);
    // Журнал: запрос и решение — владелец, выплата — кассир
    expect((await audit('finance.refund_requested', r.id))[0].actor_id).toBe(users.owner.id);
    expect((await audit('finance.refund_decided', r.id)).map((x) => x.actor_id)).toEqual([users.owner.id]);
    expect((await audit('finance.refund_paid', r.id)).map((x) => x.actor_id)).toEqual([users.cashier.id]);
    // Перечисление — бухгалтер
    const r2 = (await refund(owner(), clientId, 200_000, 'bank').expect(201)).body;
    await decide(owner(), r2.id, true).expect(204);
    await payout(cash(), r2.id).expect(403);
    await payout(acc(), r2.id).expect(204);
    expect(await fin(clientId)).toMatchObject({ advance: 1_000_000, refundedTotal: 1_000_000 });
  });

  it('п. 4: ГМ не одобряет и не отклоняет свой запрос, но отменяет его с причиной до решения', async () => {
    const clientId = await newClient();
    await pay(clientId, 1_000_000).expect(201);
    const r = (await refund(gm(), clientId, 600_000).expect(201)).body;
    expect((await decide(gm(), r.id, true).expect(403)).body.message).toContain('владелец');
    expect((await decide(gm(), r.id, false, 'Ошибся суммой').expect(403)).body.message).toContain('отмените');
    // Чужой запрос ГМ отменить не может никто: ни менеджер, ни бухгалтер, ни владелец
    for (const who of [mgr(), acc(), owner()]) await cancel(who, r.id, 'Ошибся суммой').expect(403);
    await cancel(cash(), r.id, 'Ошибся суммой').expect(403);
    // Причина обязательна
    await cancel(gm(), r.id, '').expect(400);
    await cancel(gm(), r.id, '  ').expect(400);
    await cancel(gm(), r.id, 'Ошибся суммой').expect(204);
    await cancel(gm(), r.id, 'Ещё раз').expect(409);
    // Отменённый запрос нельзя одобрить или выплатить
    expect((await decide(owner(), r.id, true).expect(409)).body.message).toContain('отменён');
    await payout(cash(), r.id).expect(409);
    // История: кто, когда, причина; аванс не менялся
    const f = await fin(clientId, mgr());
    expect(f.refunds[0]).toMatchObject({ status: 'cancelled', decidedById: users.chief_manager.id, decisionNote: 'Ошибся суммой', paidAt: null });
    expect(f.refunds[0].decidedAt).not.toBeNull();
    expect(f).toMatchObject({ advance: 1_000_000, refundsPending: 0, refundsToPayTotal: 0, refundedTotal: 0 });
    const log = await audit('finance.refund_cancelled', r.id);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actor_id: users.chief_manager.id, reason: 'Ошибся суммой' });
    // Отменённый — в списке завершённых, не в «Моих делах» владельца
    const done = (await owner().get('/api/finance/refunds?status=done').expect(200)).body as Array<{ id: string }>;
    expect(done.some((x) => x.id === r.id)).toBe(true);
    const att = (await owner().get('/api/finance/attention').expect(200)).body as { refundRequests: Array<{ id: string }> };
    expect(att.refundRequests.some((x) => x.id === r.id)).toBe(false);
  });

  it('п. 4.7: подтверждённый запрос ГМ отменить нельзя — только по правилам отмены подтверждения', async () => {
    const clientId = await newClient();
    await pay(clientId, 1_000_000).expect(201);
    const r = (await refund(gm(), clientId, 400_000).expect(201)).body;
    await decide(owner(), r.id, true).expect(204);
    expect((await cancel(gm(), r.id, 'Ошибся').expect(409)).body.message).toContain('рассмотрен');
    // Бухгалтер и менеджер свои запросы этой кнопкой не отменяют (правило только для ГМ)
    const byAcc = (await refund(acc(), clientId, 100_000).expect(201)).body;
    await cancel(acc(), byAcc.id, 'Передумал').expect(403);
    // Отмена подтверждения — прежним способом (ГМ или владелец, с причиной)
    await gm().post(`/api/finance/refunds/${r.id}/reverse`).send({ reason: 'Клиент передумал' }).expect(204);
    expect(await fin(clientId)).toMatchObject({ advance: 1_000_000, refundsToPayTotal: 0 });
  });

  it('больше доступного аванса — нельзя; одновременные запросы на одни деньги — проходит один', async () => {
    const clientId = await newClient();
    await pay(clientId, 500_000).expect(201);
    await refund(owner(), clientId, 500_001).expect(400);
    const both = await Promise.all([refund(owner(), clientId, 500_000), refund(gm(), clientId, 500_000)]);
    expect(both.map((x) => x.status).sort()).toEqual([201, 400]);
    expect(await fin(clientId)).toMatchObject({ advance: 500_000, refundsPending: 500_000 });
  });

  it('п. 3: формат ИНН, МФО и счёта проверяет сервер; неверные реквизиты не сохраняются', async () => {
    await setRequisites(gm());
    const bad: Array<[string, Record<string, string>]> = [
      ['inn', { inn: '12345678' }],
      ['inn', { inn: '1234567890' }],
      ['inn', { inn: '12345678a' }],
      ['mfo', { mfo: '0001' }],
      ['mfo', { mfo: '000011' }],
      ['account', { account: '2020800000000000000' }],
      ['account', { account: '202080000000000000001' }],
      ['vatCode', { vatCode: 'НДС-1' }],
      ['oked', { oked: 'торговля' }],
    ];
    for (const [field, patch] of bad) {
      const r = await gm().put('/api/settings').send({ company: { ...TEST_REQUISITES, ...patch } }).expect(400);
      expect(r.body.code).toBe('VALIDATION');
      expect(r.body.fields).toMatchObject({ [`company.${field}`]: 'format' });
      expect(r.body.message).toContain('Реквизиты не сохранены');
    }
    // Действующие реквизиты не изменились
    expect((await gm().get('/api/settings').expect(200)).body.company).toMatchObject({ inn: TEST_REQUISITES.inn, mfo: TEST_REQUISITES.mfo, account: TEST_REQUISITES.account });
    // Пробелы убираются; законное исключение — ПИНФЛ индивидуального предпринимателя (14 цифр)
    const ok = await owner()
      .put('/api/settings')
      .send({ company: { ...TEST_REQUISITES, inn: '00000000000000', account: '2020 8000 0000 0000 0000' } })
      .expect(200);
    expect(ok.body.company).toMatchObject({ inn: '00000000000000', account: '20208000000000000000' });
    // Пустое необязательное поле — не ошибка формата
    await gm().put('/api/settings').send({ company: { ...TEST_REQUISITES, vatCode: '', oked: '' } }).expect(200);
  });

  it('п. 2: дополнительные реквизиты сохраняются один раз и сами попадают в новые счета; старые документы — без изменений', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const rc = await gm().post('/api/stock/receipts').send({ groups: [{ ...g, units: [{ weightKg: '50' }, { weightKg: '60' }, { weightKg: '70' }] }] }).expect(201);
    const units = (await wh().get(`/api/stock/receipts/${rc.body.id}`)).body.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await wh().post(`/api/stock/receipts/${rc.body.id}/confirm`).send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) }).expect(204);
    const clientId = await newClient();
    const order = async (unitId: string) => {
      const id = (await mgr().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [unitId] }] }).expect(201)).body.id;
      return (await gm().get(`/api/orders/${id}`).expect(200)).body;
    };
    const pdf = t.app.get(PdfService);
    const html = async (invoiceId: string, lang: 'ru' | 'uz-Latn') => {
      const view = (await mgr().get(`/api/invoices/${invoiceId}`).expect(200)).body;
      const { rows } = await t.pool.query(`select requisites from invoices where id = $1`, [invoiceId]);
      return invoiceHtml(view, { logo: pdf.logo(), fontCss: '', lang, requisites: rows[0].requisites });
    };
    // Старый документ: оформлен до дополнительных реквизитов
    await setRequisites(gm());
    const o1 = await order(units[0]!.id);
    const inv1 = (await mgr().post('/api/invoices').send({ orderIds: [o1.id] }).expect(201)).body;
    // Реквизиты меняют только владелец и ГМ
    const extra = { vatCode: '000000000000', oked: '46760', director: 'Тестов Тест Тестович', accountant: 'Примерова Пример Примеровна' };
    for (const who of [mgr(), acc(), cash()]) await who.put('/api/settings').send({ company: { ...TEST_REQUISITES, ...extra } }).expect(403);
    await gm().put('/api/settings').send({ company: { ...TEST_REQUISITES, ...extra } }).expect(200);
    expect((await owner().get('/api/settings').expect(200)).body.company).toMatchObject(extra);
    // Новый счёт и накладная: реквизиты подставлены сами, менеджер их не вводит
    const o2 = await order(units[1]!.id);
    const inv2 = (await mgr().post('/api/invoices').send({ orderIds: [o2.id] }).expect(201)).body;
    const wb2 = (await mgr().post('/api/waybills').send({ lineIds: [o2.lines[0].id], driver: TEST_DRIVER }).expect(201)).body;
    const ru = await html(inv2.id, 'ru');
    expect(ru).toContain('<img src="data:image');
    expect(ru).toContain('Код НДС 000000000000');
    expect(ru).toContain('ОКЭД 46760');
    expect(ru).toContain('Тестов Тест Тестович</b>Руководитель');
    expect(ru).toContain('Примерова Пример Примеровна</b>Бухгалтер');
    const uz = await html(inv2.id, 'uz-Latn');
    expect(uz).toContain('QQS kodi 000000000000');
    expect(uz).toContain('IFUT 46760');
    expect(uz).toContain('</b>Rahbar');
    const wb = (await mgr().get(`/api/waybills/${wb2.id}/pdf?html=1&lang=ru`).expect(200)).text;
    expect(wb).toContain('<img src="data:image');
    expect(wb).toContain('Код НДС 000000000000');
    await mgr().get(`/api/invoices/${inv2.id}/pdf?lang=uz-Latn`).expect(200);
    // Старый счёт хранит прежние реквизиты: без дополнительных полей, печатается как раньше
    const old = await html(inv1.id, 'ru');
    expect(old).not.toContain('Код НДС');
    expect(old).not.toContain('Тестов Тест Тестович');
    await mgr().get(`/api/invoices/${inv1.id}/pdf?lang=ru`).expect(200);
    // Без обязательных реквизитов печать запрещена — с перечнем полей
    await gm().put('/api/settings').send({ company: { ...TEST_REQUISITES, ...extra, bank: '', account: '' } }).expect(200);
    const o3 = await order(units[2]!.id);
    const inv3 = (await mgr().post('/api/invoices').send({ orderIds: [o3.id] }).expect(201)).body;
    const r = await mgr().get(`/api/invoices/${inv3.id}/pdf?lang=ru`).expect(409);
    expect(r.body.code).toBe('REQUISITES_MISSING');
    expect((await mgr().get(`/api/invoices/${inv3.id}`).expect(200)).body.missingRequisites).toEqual(['bank', 'account']);
  });
});
