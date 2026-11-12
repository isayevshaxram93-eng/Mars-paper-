import { ROLES, type Role } from '@mars/shared';
import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addClient } from './clients-helpers';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { issueByWaybill, pricedProduct } from './orders-helpers';

type G = { productId: string; formatId: string };
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent' }).format(new Date());
const shift = (d: string, days: number) => new Date(Date.parse(`${d}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const binary = (r: import('supertest').Test) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
/** Текст всех XML-частей файла .xlsx (для проверки содержимого). */
function xlsxText(buf: Buffer): string {
  let out = '';
  let i = 0;
  while (buf.readUInt32LE(i) === 0x04034b50) {
    const size = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extra = buf.readUInt16LE(i + 28);
    const start = i + 30 + nameLen + extra;
    out += inflateRawSync(buf.subarray(start, start + size)).toString('utf8');
    i = start + size;
  }
  return out;
}

/** Шаг 9, блок 4 (docs/18): отчёты (У9-10…У9-13, У9-27), должники, напоминания WhatsApp (У9-14…У9-16). */
describe('отчёты, должники и напоминания', () => {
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

  async function inStock(g: G, weights: string[]) {
    const r = await gm().post('/api/stock/receipts').send({ groups: [{ ...g, units: weights.map((w) => ({ weightKg: w })) }] }).expect(201);
    const units = (await wh().get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await wh().post(`/api/stock/receipts/${r.body.id}/confirm`).send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) }).expect(204);
    return units.map((u) => u.id);
  }
  const rollOrder = async (who: Agent, clientId: string, g: G, unit: string, discount = 0) =>
    (await who.post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [unit], discount }] }).expect(201)).body.id as string;
  const pay = (clientId: string, amount: number, method = 'cash', who = cash()) => who.post('/api/finance/payments').send({ clientId, amount, method, idempotencyKey: randomUUID() }).expect(201);
  const rep = (who: Agent, kind: string, q = '') => who.get(`/api/reports/${kind}?from=${today()}&to=${today()}${q}`);

  it('доступ по ролям (У9-13) проверяется на сервере, в том числе для выгрузки', async () => {
    const can: Record<Role, string[]> = {
      owner: ['sales', 'payments', 'debts', 'discounts', 'shipments', 'stock', 'overdue'],
      chief_manager: ['sales', 'payments', 'debts', 'discounts', 'shipments', 'stock', 'overdue'],
      accountant: ['payments', 'debts', 'overdue'],
      manager: ['sales', 'discounts', 'debts', 'overdue'],
      cashier: [],
      warehouse: [],
      cutter: [],
    };
    for (const role of ROLES) {
      for (const kind of ['sales', 'payments', 'debts', 'discounts', 'shipments', 'stock', 'overdue']) {
        expect((await rep(agents[role], kind)).status, `${role} ${kind}`).toBe(can[role].includes(kind) ? 200 : 403);
      }
      expect((await rep(agents[role], 'payments', '&format=xlsx')).status, role).toBe(can[role].includes('payments') ? 200 : 403);
      expect((await agents[role].get('/api/reports/debtors')).status, role).toBe(can[role].includes('debts') ? 200 : 403);
    }
    // Себестоимость не показывается ни в одном отчёте
    expect(JSON.stringify((await rep(gm(), 'stock')).body)).not.toMatch(/cost|себестоим/i);
  });

  it('продажи — по дате выдачи (У9-27); менеджер видит только свои; Excel и PDF совпадают с экраном', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000, maxDiscount: 1_000 });
    const [a, b, c] = await inStock(g, ['100.0', '200.0', '300.0']);
    const clientId = await addClient(gm(), users.manager.id);
    const issued = await rollOrder(mgr(), clientId, g, a!, 500);
    await rollOrder(mgr(), clientId, g, b!); // оформлен, но не выдан — не продажа
    const other = await createUser(t.pool, 'manager');
    const otherAgent = await loginAs(t.app, other.login, PASSWORD);
    const otherClient = await addClient(gm(), other.id);
    const foreign = await rollOrder(otherAgent, otherClient, g, c!);
    await pay(clientId, 950_000);
    await pay(otherClient, 3_000_000);
    expect((await issueByWaybill(mgr(), wh(), issued)).status).toBe(204);
    expect((await issueByWaybill(gm(), wh(), foreign)).status).toBe(204);
    const all = (await rep(gm(), 'sales').expect(200)).body;
    const ops = all.sections.find((s: { key: string }) => s.key === 'operations').rows as Array<{ order: string; sum: number; kg: number }>;
    const num = async (id: string) => (await gm().get(`/api/orders/${id}`)).body.number;
    expect(ops.map((r) => r.order)).toEqual(expect.arrayContaining([await num(issued), await num(foreign)]));
    expect(ops.find((r) => r.order === undefined)).toBeUndefined();
    const mine = (await rep(mgr(), 'sales').expect(200)).body;
    const myOps = mine.sections.find((s: { key: string }) => s.key === 'operations').rows as Array<{ order: string; sum: number; kg: number }>;
    expect(myOps.map((r) => r.order)).toContain(await num(issued));
    expect(myOps.map((r) => r.order)).not.toContain(await num(foreign));
    expect(mine.options.managers).toEqual([]);
    const issuedNumber = await num(issued);
    const row = myOps.find((r) => r.order === issuedNumber)!;
    expect(row).toMatchObject({ sum: 950_000, kg: 100 });
    // Итог = сумма строк, до сума
    expect(all.summary[0].value).toBe(ops.reduce((s, r) => s + r.sum, 0));
    // Скидки: 500 сум × 100 кг = 50 000 сум
    const disc = (await rep(mgr(), 'discounts').expect(200)).body;
    expect(disc.sections[1].rows.find((r: { order: string }) => r.order === row.order)).toMatchObject({ discount: 50_000, perUnit: 500 });
    // Excel — те же числа
    const x = await binary(rep(gm(), 'sales', '&format=xlsx')).expect(200);
    expect(x.headers['content-type']).toContain('spreadsheetml');
    const text = xlsxText(x.body as Buffer);
    expect(text).toContain(`<v>${all.summary[0].value}</v>`);
    expect(text).toContain(row.order);
    const pdf = await binary(rep(gm(), 'sales', '&format=pdf'));
    if (pdf.status !== 503) expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    const { rows } = await t.pool.query(`select new_values from audit_log where action = 'report.exported' and actor_id = $1 order by id desc limit 1`, [users.chief_manager.id]);
    expect(rows[0].new_values.format).toBe('pdf');
  }, 60_000);

  it('оплаты: итоги по способам и дням, отмены — отдельно', async () => {
    const clientId = await addClient(gm(), users.manager.id);
    const before = (await rep(agents.accountant, 'payments', `&clientId=${clientId}`).expect(200)).body;
    expect(before.summary[0].value).toBe(0);
    await pay(clientId, 100_000, 'cash');
    const p2 = (await pay(clientId, 250_000, 'bank', agents.accountant)).body;
    await agents.accountant.post(`/api/finance/payments/${p2.id}/cancel`).send({ reason: 'Ошибка суммы' }).expect(204);
    const r = (await rep(agents.accountant, 'payments', `&clientId=${clientId}`).expect(200)).body;
    expect(r.summary.map((s: { value: number }) => s.value)).toEqual([100_000, 250_000, 0, 0]);
    expect(r.sections[0].rows.find((x: { id: string }) => x.id === 'cash').amount).toBe(100_000);
    expect(r.sections[3].rows[0]).toMatchObject({ amount: 250_000, reason: 'Ошибка суммы' });
  });

  it('долги на дату, анализ просрочки по срокам, список должников (У9-10)', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [a, b, c] = await inStock(g, ['100.0', '100.0', '100.0']);
    const clientId = await addClient(gm(), users.manager.id);
    await gm().put(`/api/finance/clients/${clientId}/credit`).send({ limit: 10_000_000, days: 10 }).expect(204);
    const ids = [];
    for (const u of [a!, b!, c!]) {
      const o = await rollOrder(mgr(), clientId, g, u);
      await mgr().post(`/api/orders/${o}/credit`).expect(200);
      expect((await issueByWaybill(mgr(), wh(), o)).status).toBe(204);
      ids.push(o);
    }
    // Сроки оплаты: 5, 40 и 90 дней назад (вымышленная просрочка)
    for (const [i, days] of [[0, 5], [1, 40], [2, 90]] as const) {
      await t.pool.query(`update orders set due_at = now() - make_interval(days => $2) where id = $1`, [ids[i], days]);
    }
    const ov = (await rep(gm(), 'overdue', `&clientId=${clientId}`).expect(200)).body;
    expect(ov.sections[0].rows.map((r: { overdue: number }) => r.overdue)).toEqual([1_000_000, 1_000_000, 1_000_000]);
    const d60 = (await rep(gm(), 'overdue', `&clientId=${clientId}&bucket=d60plus`).expect(200)).body;
    expect(d60.sections[2].rows).toHaveLength(1);
    const debts = (await rep(agents.accountant, 'debts', `&clientId=${clientId}`).expect(200)).body;
    expect(debts.summary[0].value).toBe(3_000_000);
    // Вчера долгов ещё не было: выдано сегодня
    const yesterday = (await agents.accountant.get(`/api/reports/debts?to=${shift(today(), -1)}&clientId=${clientId}`).expect(200)).body;
    expect(yesterday.summary[0].value).toBe(0);
    const list = (await mgr().get('/api/reports/debtors').expect(200)).body;
    const row = list.find((r: { clientId: string }) => r.clientId === clientId);
    expect(row).toMatchObject({ debt: 3_000_000, overdue: 3_000_000, buckets: { d30: 1_000_000, d60: 1_000_000, d60plus: 1_000_000 }, limit: 10_000_000, used: 3_000_000, canRemind: true });
    expect(row.overdueDays).toBeGreaterThanOrEqual(90);
    // Чужой менеджер не видит этого должника
    const other = await loginAs(t.app, (await createUser(t.pool, 'manager')).login, PASSWORD);
    expect((await other.get('/api/reports/debtors').expect(200)).body.some((r: { clientId: string }) => r.clientId === clientId)).toBe(false);
    expect((await agents.accountant.get('/api/reports/debtors').expect(200)).body.find((r: { clientId: string }) => r.clientId === clientId).canRemind).toBe(false);
  });

  it('WhatsApp: номер только из карточки, по умолчанию «Оплата»; «Напоминание открыто»; права (У9-14…У9-16)', async () => {
    const clientId = await addClient(gm(), users.manager.id);
    await gm().post(`/api/clients/${clientId}/contacts`).send({ fullName: 'Бухгалтер клиента (тест)', phone: '+998 93 111-22-33', roles: ['payment'], position: null, branchId: null }).expect(201);
    const draft = (await mgr().get(`/api/reminders/draft?clientId=${clientId}`).expect(200)).body;
    expect(draft.phones).toHaveLength(2);
    const pay = draft.phones.find((p: { payment: boolean }) => p.payment);
    expect(draft.defaultContactId).toBe(pay.contactId);
    expect(draft.texts.ru).toContain('Здравствуйте');
    expect(draft.texts.uz).toContain('Assalomu alaykum');
    // Бухгалтер, кассир, склад — без кнопки; чужой менеджер — нельзя
    for (const role of ['accountant', 'cashier', 'warehouse', 'cutter'] as const) {
      expect((await agents[role].get(`/api/reminders/draft?clientId=${clientId}`)).status, role).toBe(403);
    }
    const other = await loginAs(t.app, (await createUser(t.pool, 'manager')).login, PASSWORD);
    await other.get(`/api/reminders/draft?clientId=${clientId}`).expect(403);
    // Номер не из карточки — нельзя
    await mgr().post('/api/reminders').send({ clientId, contactId: randomUUID(), locale: 'ru', text: 'Проверка напоминания' }).expect(400);
    const text = `${draft.texts.ru} Как договаривались по телефону.`;
    const r = (await mgr().post('/api/reminders').send({ clientId, contactId: pay.contactId, locale: 'ru', text }).expect(201)).body;
    expect(r.url).toBe(`https://wa.me/998931112233?text=${encodeURIComponent(text)}`);
    // ГМ и владелец — любому клиенту
    await gm().post('/api/reminders').send({ clientId, contactId: null, locale: 'uz', text: draft.texts.uz }).expect(201);
    const hist = (await mgr().get(`/api/reminders?clientId=${clientId}`).expect(200)).body;
    expect(hist[1]).toMatchObject({ phone: '998931112233', text, status: 'opened', locale: 'ru' });
    await expect(t.pool.query(`update client_reminders set status = 'sent' where client_id = $1`, [clientId])).rejects.toThrow();
    const { rows } = await t.pool.query(`select new_values from audit_log where action = 'client.reminder_opened' and object_id = $1`, [clientId]);
    expect(rows.every((x) => x.new_values.status === 'opened')).toBe(true);
  });
});
