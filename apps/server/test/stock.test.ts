import { ROLES, type Me, type Role } from '@mars/shared';
import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AuthContext } from '../src/auth/auth.decorators';
import { StockService } from '../src/stock/stock.service';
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
import { addClient } from './clients-helpers';
import { workshopOrder } from './orders-helpers';

/**
 * Склад-минимум: поступление, наличие, резчик, резервы, выдача, корректировка
 * (ТЗ 1.1, разделы 3.6 и 4; решения С5-1…С5-4). Все данные вымышленные.
 */
describe('склад-минимум', () => {
  let t: TestApp;
  let svc: StockService;
  const agents = {} as Record<Role, Agent>;
  const users = {} as Record<Role, CreatedUser>;
  let cutter2: Agent;
  let clientId: string;

  const ctxOf = (u: CreatedUser): AuthContext => ({
    sessionId: 'test',
    user: { id: u.id, login: u.login, fullName: 'Тест', role: u.role, staffAdmin: false, locale: 'ru', mustChangePassword: false } as Me,
  });
  const gm = () => agents.chief_manager;
  const wh = () => agents.warehouse;
  const future = (days = 3) => new Date(Date.now() + days * 86_400_000);

  beforeAll(async () => {
    t = await createTestApp();
    svc = t.app.get(StockService);
    await clearAttempts(t.pool);
    users.owner = await ensureOwner(t.pool);
    agents.owner = await loginAs(t.app, users.owner.login, users.owner.password);
    for (const role of ROLES.filter((r) => r !== 'owner')) {
      users[role] = await createUser(t.pool, role);
      agents[role] = await loginAs(t.app, users[role].login, PASSWORD);
    }
    const c2 = await createUser(t.pool, 'cutter');
    cutter2 = await loginAs(t.app, c2.login, PASSWORD);
    clientId = await addClient(agents.chief_manager, users.manager.id);
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
  });

  /** Вымышленный товар с форматом в каталоге. */
  async function product(category: 'roll_paper' | 'laminate' | 'china_sheets' = 'roll_paper') {
    const p = await gm()
      .post('/api/catalog/products')
      .send({ category, manufacturerName: `TEST-${randomInt(100_000, 999_999)}`, typeName: category === 'laminate' ? 'Глянец' : 'FBB', densityGsm: category === 'laminate' ? null : 230 })
      .expect(201);
    const f = await gm()
      .post(`/api/catalog/products/${p.body.id}/formats`)
      .send(category === 'china_sheets' ? { widthCm: '70', lengthCm: '100', sheetsPerPack: 250 } : { widthCm: '62' })
      .expect(201);
    await gm()
      .post(`/api/catalog/products/${p.body.id}/prices`)
      .send({ formatId: category === 'china_sheets' ? f.body.id : null, basePrice: 15_000, maxDiscount: 500, ...(category === 'roll_paper' ? { cut: { basePrice: 15_000, maxDiscount: 500, minPrice: null } } : {}) })
      .expect(201);
    return { productId: p.body.id as string, formatId: f.body.id as string };
  }

  /**
   * Резчик берёт рулон для заказа «Передан в цех» (З6-3). Заказ — 1 лист 62×100 см (0,1 кг резерва).
   */
  async function take(a: Agent, unitId: string, g: { productId: string; formatId: string }) {
    const { lineId } = await workshopOrder(agents.manager, clientId, g);
    return a.post(`/api/stock/cutter/${unitId}/take`).send({ lineIds: [lineId] });
  }

  /** Поступление от главного менеджера: веса рулонов и заводские номера. */
  function receipt(g: { productId: string; formatId: string }, weights: string[], factory: Array<string | null> = [], extra: Record<string, unknown> = {}) {
    return gm()
      .post('/api/stock/receipts')
      .send({ groups: [{ ...g, costPerKgUsd: '0,65', units: weights.map((w, i) => ({ weightKg: w, factoryNumber: factory[i] ?? null })) }], ...extra });
  }

  /** Поступление сразу принято складом без расхождений. Возвращает id рулонов. */
  async function inStock(g: { productId: string; formatId: string }, weights: string[]) {
    const r = await receipt(g, weights).expect(201);
    const view = (await wh().get(`/api/stock/receipts/${r.body.id}`).expect(200)).body;
    const units = view.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await wh()
      .post(`/api/stock/receipts/${r.body.id}/confirm`)
      .send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) })
      .expect(204);
    return units.map((u) => u.id);
  }

  async function row(g: { productId: string; formatId: string }, who = agents.manager) {
    const list = (await who.get('/api/stock').expect(200)).body as Array<{ productId: string; formatId: string }>;
    return list.find((r) => r.productId === g.productId && r.formatId === g.formatId) as Record<string, unknown> | undefined;
  }

  // ---------- Поступление ----------

  it('поступление: главный менеджер вводит, до приёмки бумаги нет в наличии, склад вносит факт (У-1, С5-3)', async () => {
    const g = await product();
    const r = await receipt(g, ['755', '780,5', '700']).expect(201);
    expect(await row(g)).toBeUndefined();

    const view = (await wh().get(`/api/stock/receipts/${r.body.id}`).expect(200)).body;
    expect(view).toMatchObject({ status: 'awaiting', unitsCount: 3, declaredKg: '2235.5' });
    expect(view.number).toMatch(/^P-\d{6}$/);
    const [a, b, c] = view.groups[0].units;
    expect(a.number).toMatch(/^R-\d{6}$/);

    // Главный менеджер подтвердить сам не может — только заведующий складом
    await gm().post(`/api/stock/receipts/${r.body.id}/confirm`).send({ lines: [] }).expect(403);
    // Нужно отметить каждый рулон
    await wh().post(`/api/stock/receipts/${r.body.id}/confirm`).send({ lines: [{ unitId: a.id, actualKg: '755' }] }).expect(400);

    await wh()
      .post(`/api/stock/receipts/${r.body.id}/confirm`)
      .send({ lines: [{ unitId: a.id, actualKg: '755' }, { unitId: b.id, actualKg: '778.9' }, { unitId: c.id, actualKg: null }] })
      .expect(204);

    const s = await row(g);
    expect(s).toMatchObject({ totalKg: '1533.9', freeKg: '1533.9', reservedUnitsKg: '0.0' });
    expect((s!.units as unknown[]).length).toBe(2);
    const done = (await gm().get(`/api/stock/receipts/${r.body.id}`).expect(200)).body;
    expect(done).toMatchObject({ status: 'confirmed', actualKg: '1533.9', discrepancies: 2 });
    const { rows } = await t.pool.query(`select new_values from audit_log where object_id = $1 and action = 'stock.receipt_confirmed'`, [r.body.id]);
    expect(rows[0].new_values.discrepancies).toEqual([
      { number: b.number, declared: '780.5', actual: '778.9' },
      { number: c.number, declared: '700.0', actual: null },
    ]);
  });

  it('повторная приёмка: два заведующих одновременно — принимается один раз', async () => {
    const g = await product();
    const r = await receipt(g, ['500']).expect(201);
    const units = (await wh().get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].units;
    const wh2 = await loginAs(t.app, (await createUser(t.pool, 'warehouse')).login, PASSWORD);
    const body = { lines: [{ unitId: units[0].id, actualKg: '500' }] };
    const [x, y] = await Promise.all([wh().post(`/api/stock/receipts/${r.body.id}/confirm`).send(body), wh2.post(`/api/stock/receipts/${r.body.id}/confirm`).send(body)]);
    expect([x.status, y.status].sort()).toEqual([204, 409]);
    expect((await row(g))!.totalKg).toBe('500.0');
  });

  it('один и тот же рулон нельзя принять повторно: заводской номер у производителя не повторяется (С5-1)', async () => {
    const g = await product();
    await receipt(g, ['500'], ['ab-1001']).expect(201);
    const again = await receipt(g, ['500'], ['AB-1001']).expect(409);
    expect(again.body).toMatchObject({ code: 'DUPLICATE', fields: { factoryNumbers: 'AB-1001' } });
    // Внутри одного поступления — тоже
    await receipt(g, ['500', '510'], ['X-1', 'x-1']).expect(409);
    // Без заводского номера ограничения нет
    await receipt(g, ['500', '510']).expect(201);
  });

  it('повторное нажатие «Сохранить» не создаёт второе поступление (раздел 4.4)', async () => {
    const g = await product();
    const key = randomUUID();
    const results = await Promise.all([receipt(g, ['600'], [], { idempotencyKey: key }), receipt(g, ['600'], [], { idempotencyKey: key })]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    expect(results[0]!.body.id).toBe(results[1]!.body.id);
    const { rows } = await t.pool.query(`select count(*)::int as n from stock_units where product_id = $1`, [g.productId]);
    expect(rows[0].n).toBe(1);
  });

  it('отмена поступления до приёмки; принятое не отменить', async () => {
    const g = await product();
    const r = await receipt(g, ['500'], ['C-77']).expect(201);
    await wh().post(`/api/stock/receipts/${r.body.id}/cancel`).expect(403);
    await gm().post(`/api/stock/receipts/${r.body.id}/cancel`).expect(204);
    await gm().post(`/api/stock/receipts/${r.body.id}/cancel`).expect(409);
    // Номер отменённого рулона снова можно принять
    await receipt(g, ['500'], ['C-77']).expect(201);
  });

  it('себестоимость в USD видят только владелец и главный менеджер (С5-2, №143)', async () => {
    const g = await product();
    const r = await receipt(g, ['500']).expect(201);
    expect((await gm().get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].costPerKgUsd).toBe('0.65');
    expect((await agents.owner.get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].costPerKgUsd).toBe('0.65');
    expect((await wh().get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].costPerKgUsd).toBeNull();
    await receipt(g, ['500'], [], { groups: [{ ...g, costPerKgUsd: '-1', units: [{ weightKg: '1' }] }] }).expect(400);
  });

  it('вес: точно 0,1 кг, без отрицательных, нулевых и лишних нулей', async () => {
    const g = await product();
    for (const bad of ['0', '-5', '12.34', '50000', 'abc', '']) {
      const r = await receipt(g, [bad]);
      expect(r.status, bad).toBe(400);
    }
    const ids = await inStock(g, ['0.1', '0.2']);
    expect(ids).toHaveLength(2);
    expect((await row(g))!.totalKg).toBe('0.3'); // а не 0,30000000000000004
  });

  // ---------- Резчик ----------

  it('резчик берёт рулон и вводит остаток: тот же номер, история, 0 закрывает рулон (У-2)', async () => {
    const g = await product();
    const [id] = await inStock(g, ['780']);
    expect((await take(agents.cutter, id!, g)).status).toBe(204);
    await agents.cutter.post(`/api/stock/cutter/${id}/take`).expect(204); // повторное нажатие
    // 0,1 кг — резерв тестового заказа на листы, для которого взят рулон
    expect((await row(g))!).toMatchObject({ cuttingKg: '780.0', freeKg: '779.9', availableForSheetsKg: '779.9' });

    await agents.cutter.post(`/api/stock/cutter/${id}/remainder`).send({ remainderKg: '780,1' }).expect(400);
    await cutter2.post(`/api/stock/cutter/${id}/remainder`).send({ remainderKg: '100' }).expect(409);
    await agents.cutter.post(`/api/stock/cutter/${id}/remainder`).send({ remainderKg: '312,4' }).expect(200);

    const u = (await agents.manager.get(`/api/stock/units/${id}`).expect(200)).body;
    expect(u).toMatchObject({ state: 'free', currentKg: '312.4', initialKg: '780.0' });
    expect(u.movements.map((m: { type: string; deltaKg: string }) => [m.type, m.deltaKg])).toEqual([
      ['cut_return', '-467.6'],
      ['cut_take', '0.0'],
      ['receipt', '780.0'],
    ]);
    expect((await row(g))!.units).toEqual([expect.objectContaining({ weightKg: '312.4', partial: true })]);

    expect((await take(agents.cutter, id!, g)).status).toBe(204);
    await agents.cutter.post(`/api/stock/cutter/${id}/remainder`).send({ remainderKg: '0' }).expect(200);
    expect((await agents.manager.get(`/api/stock/units/${id}`)).body).toMatchObject({ state: 'used_up', currentKg: '0.0' });
    expect(await row(g)).toBeUndefined();
  });

  it('два резчика одновременно берут один рулон — рулон у одного (раздел 4.4)', async () => {
    const g = await product();
    const [id] = await inStock(g, ['650']);
    const { lineId } = await workshopOrder(agents.manager, clientId, g);
    const [a, b] = await Promise.all([
      agents.cutter.post(`/api/stock/cutter/${id}/take`).send({ lineIds: [lineId] }),
      cutter2.post(`/api/stock/cutter/${id}/take`).send({ lineIds: [lineId] }),
    ]);
    expect([a.status, b.status].sort()).toEqual([204, 409]);
    const view = (await agents.cutter.get('/api/stock/cutter').expect(200)).body;
    const view2 = (await cutter2.get('/api/stock/cutter').expect(200)).body;
    expect(view.mine.length + view2.mine.length).toBeGreaterThanOrEqual(1);
    expect([...view.mine, ...view2.mine].filter((m: { id: string }) => m.id === id)).toHaveLength(1);
  });

  it('ламинацию и упаковки не режут; резчик видит только свободную рулонную бумагу без цен', async () => {
    const lam = await product('laminate');
    const [lid] = await inStock(lam, ['35.4']);
    await agents.cutter.post(`/api/stock/cutter/${lid}/take`).expect(400);
    const view = (await agents.cutter.get('/api/stock/cutter')).body;
    expect(JSON.stringify(view)).not.toMatch(/basePrice|cost/);
    await agents.cutter.get('/api/stock').expect(403);
  });

  // ---------- Резервы и выдача ----------

  it('два менеджера одновременно резервируют один рулон — резерв один (№133, T-30)', async () => {
    const g = await product();
    const [id] = await inStock(g, ['700']);
    const results = await Promise.allSettled([
      svc.reserveUnits(ctxOf(users.manager), { unitIds: [id!], expiresAt: future(), orderRef: 'A', note: null, idempotencyKey: null }, null),
      svc.reserveUnits(ctxOf(users.chief_manager), { unitIds: [id!], expiresAt: future(), orderRef: 'B', note: null, idempotencyKey: null }, null),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason.getResponse().code).toBe('CONFLICT');
    expect((await row(g))!).toMatchObject({ reservedUnitsKg: '700.0', freeKg: '0.0' });
    const { rows } = await t.pool.query(`select count(*)::int as n from reservations where product_id = $1`, [g.productId]);
    expect(rows[0].n).toBe(1);
  });

  it('резерв под листы: «Доступно только N кг»; целый рулон не продаётся в ущерб листам (раздел 4.2)', async () => {
    const g = await product();
    const [r1, r2] = await inStock(g, ['600', '400']);
    const reserve = (kgT: number, who: CreatedUser) =>
      svc.reserveWeight(ctxOf(who), { ...g, weightTenths: kgT, expiresAt: future(), orderRef: null, note: null, idempotencyKey: null }, null);
    const res = await Promise.allSettled([reserve(6000, users.manager), reserve(6000, users.chief_manager)]);
    expect(res.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const err = (res.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason.getResponse();
    expect(err).toMatchObject({ code: 'NOT_ENOUGH', fields: { availableKg: '400.0' } });
    expect((await row(g))!).toMatchObject({ reservedWeightKg: '600.0', freeKg: '400.0', availableForSheetsKg: '400.0' });
    // Продать целиком 600-кг рулон нельзя: под листы останется 400 < 600
    await expect(svc.reserveUnits(ctxOf(users.manager), { unitIds: [r1!], expiresAt: future(), orderRef: null, note: null, idempotencyKey: null }, null)).rejects.toMatchObject({ response: { code: 'NOT_ENOUGH' } });
    // 400-кг рулон тоже: останется 600 = 600 — можно
    await svc.reserveUnits(ctxOf(users.manager), { unitIds: [r2!], expiresAt: future(), orderRef: null, note: null, idempotencyKey: null }, null);
    expect((await row(g))!).toMatchObject({ freeKg: '0.0', availableForSheetsKg: '0.0' });
  });

  it('повторный резерв с тем же ключом не создаёт второй (T-32)', async () => {
    const g = await product();
    const [id] = await inStock(g, ['300']);
    const key = randomUUID();
    const input = { unitIds: [id!], expiresAt: future(), orderRef: null, note: null, idempotencyKey: key };
    const a = await svc.reserveUnits(ctxOf(users.manager), input, null);
    const b = await svc.reserveUnits(ctxOf(users.manager), input, null);
    expect(a).toBe(b);
  });

  it('резчик и менеджер одновременно: один берёт рулон в резку, другой резервирует — выигрывает один', async () => {
    const g = await product();
    // Второй рулон — чтобы резерва тестового заказа на листы хватало и при продаже первого целиком.
    const [id] = await inStock(g, ['500', '300']);
    const { lineId } = await workshopOrder(agents.manager, clientId, g);
    const [take, reserve] = await Promise.allSettled([
      agents.cutter.post(`/api/stock/cutter/${id}/take`).send({ lineIds: [lineId] }).then((r) => (r.status === 204 ? r : Promise.reject(r))),
      svc.reserveUnits(ctxOf(users.manager), { unitIds: [id!], expiresAt: future(), orderRef: null, note: null, idempotencyKey: null }, null),
    ]);
    expect([take.status, reserve.status].filter((s) => s === 'fulfilled')).toHaveLength(1);
    const u = (await agents.manager.get(`/api/stock/units/${id}`)).body;
    expect(['cutting', 'reserved']).toContain(u.state);
  });

  it('выдача: склад подтверждает, рулоны списаны, двойная выдача невозможна (T-34)', async () => {
    const g = await product();
    const [a, b] = await inStock(g, ['700', '650.5']);
    const resId = await svc.reserveUnits(ctxOf(users.manager), { unitIds: [a!, b!], expiresAt: future(), orderRef: 'Z-тест', note: null, idempotencyKey: null }, null);
    await agents.manager.post(`/api/stock/reservations/${resId}/issue`).expect(403);
    const list = (await wh().get('/api/stock/reservations').expect(200)).body;
    expect(list.find((r: { id: string }) => r.id === resId)).toMatchObject({ weightKg: '1350.5', kind: 'units' });
    const wh2 = await loginAs(t.app, (await createUser(t.pool, 'warehouse')).login, PASSWORD);
    const [x, y] = await Promise.all([wh().post(`/api/stock/reservations/${resId}/issue`), wh2.post(`/api/stock/reservations/${resId}/issue`)]);
    expect([x.status, y.status].sort()).toEqual([204, 409]);
    expect(await row(g)).toBeUndefined();
    const u = (await agents.manager.get(`/api/stock/units/${a}`)).body;
    expect(u).toMatchObject({ state: 'issued', currentKg: '0.0' });
    expect(u.movements[0]).toMatchObject({ type: 'issue', deltaKg: '-700.0' });
  });

  it('резерв со сроком: просроченный продолжает удерживать бумагу, главный менеджер продлевает или отменяет (С5-4)', async () => {
    const g = await product();
    const [id] = await inStock(g, ['400']);
    const resId = await svc.reserveUnits(ctxOf(users.manager), { unitIds: [id!], expiresAt: future(1), orderRef: null, note: null, idempotencyKey: null }, null);
    await t.pool.query(`update reservations set expires_at = now() - interval '1 hour' where id = $1`, [resId]);
    const r = (await gm().get('/api/stock/reservations').expect(200)).body.find((x: { id: string }) => x.id === resId);
    expect(r.expired).toBe(true);
    expect((await row(g))!.reservedUnitsKg).toBe('400.0'); // бумага по-прежнему в резерве
    await agents.manager.post(`/api/stock/reservations/${resId}/extend`).send({ expiresAt: future(7) }).expect(403);
    await gm().post(`/api/stock/reservations/${resId}/extend`).send({ expiresAt: future(7) }).expect(204);
    await gm().post(`/api/stock/reservations/${resId}/cancel`).send({ reason: 'Клиент отказался' }).expect(204);
    expect((await row(g))!).toMatchObject({ reservedUnitsKg: '0.0', freeKg: '400.0' });
  });

  // ---------- Корректировка ----------

  it('корректировка: склад вводит с причиной, главный менеджер подтверждает; история сохраняется (№141–142)', async () => {
    const g = await product();
    const [id] = await inStock(g, ['500']);
    await agents.manager.post('/api/stock/corrections').send({ unitId: id, newKg: '498', reason: 'Перевес' }).expect(403);
    await wh().post('/api/stock/corrections').send({ unitId: id, newKg: '498', reason: '' }).expect(400);
    const c = await wh().post('/api/stock/corrections').send({ unitId: id, newKg: '498,5', reason: 'Контрольное взвешивание' }).expect(201);
    await wh().post('/api/stock/corrections').send({ unitId: id, newKg: '497', reason: 'Ещё раз' }).expect(409);
    expect((await row(g))!.totalKg).toBe('500.0'); // до подтверждения вес не меняется
    // Подтверждает только главный менеджер (раздел 8 ТЗ: владелец — нет)
    await agents.owner.post(`/api/stock/corrections/${c.body.id}/decide`).send({ confirm: true }).expect(403);
    await wh().post(`/api/stock/corrections/${c.body.id}/decide`).send({ confirm: true }).expect(403);
    await gm().post(`/api/stock/corrections/${c.body.id}/decide`).send({ confirm: true }).expect(204);
    await gm().post(`/api/stock/corrections/${c.body.id}/decide`).send({ confirm: true }).expect(409);
    const u = (await gm().get(`/api/stock/units/${id}`)).body;
    expect(u.currentKg).toBe('498.5');
    expect(u.movements[0]).toMatchObject({ type: 'correction', deltaKg: '-1.5', reason: 'Контрольное взвешивание' });
    expect(u.movements).toHaveLength(2); // история прихода не уничтожена
  });

  it('корректировка не применяется, если рулон изменился после запроса', async () => {
    const g = await product();
    const [id] = await inStock(g, ['500']);
    const c = await wh().post('/api/stock/corrections').send({ unitId: id, newKg: '490', reason: 'Сверка' }).expect(201);
    expect((await take(agents.cutter, id!, g)).status).toBe(204);
    await agents.cutter.post(`/api/stock/cutter/${id}/remainder`).send({ remainderKg: '200' }).expect(200);
    await gm().post(`/api/stock/corrections/${c.body.id}/decide`).send({ confirm: true }).expect(409);
    await gm().post(`/api/stock/corrections/${c.body.id}/decide`).send({ confirm: false, note: 'Рулон уже резали' }).expect(204);
    expect((await gm().get(`/api/stock/units/${id}`)).body.currentKg).toBe('200.0');
  });

  // ---------- Списать больше, чем есть; сбои; целостность ----------

  it('списать больше, чем есть, невозможно — ни через программу, ни командой базы (№60)', async () => {
    const g = await product();
    const [id] = await inStock(g, ['100']);
    await wh().post('/api/stock/corrections').send({ unitId: id, newKg: '-5', reason: 'Ошибка' }).expect(400);
    expect((await take(agents.cutter, id!, g)).status).toBe(204);
    await agents.cutter.post(`/api/stock/cutter/${id}/remainder`).send({ remainderKg: '150' }).expect(400);
    await expect(t.pool.query(`update stock_units set current_weight_kg = -1 where id = $1`, [id])).rejects.toThrow(/check/);
  });

  it('вес рулона нельзя изменить без записи в истории, а историю — переписать', async () => {
    const g = await product();
    const [id] = await inStock(g, ['100']);
    await expect(t.pool.query(`update stock_units set current_weight_kg = 90 where id = $1`, [id])).rejects.toThrow(/не совпадает с историей/);
    await expect(
      t.pool.query(`insert into stock_movements (unit_id, type, delta_kg, weight_after_kg) values ($1, 'correction', -5, 90)`, [id]),
    ).rejects.toThrow(/не сходится/);
    await expect(t.pool.query(`update stock_movements set delta_kg = 1 where unit_id = $1`, [id])).rejects.toThrow(/нельзя/);
    await expect(t.pool.query(`delete from stock_units where id = $1`, [id])).rejects.toThrow(/нельзя/);
  });

  it('ошибка посреди операции: ничего не записывается наполовину', async () => {
    const g = await product();
    const before = (await t.pool.query(`select count(*)::int as n from stock_units`)).rows[0].n;
    // Вторая группа ссылается на чужой формат — поступление не создаётся целиком
    const other = await product();
    await gm()
      .post('/api/stock/receipts')
      .send({ groups: [{ ...g, units: [{ weightKg: '100' }] }, { productId: g.productId, formatId: other.formatId, units: [{ weightKg: '100' }] }] })
      .expect(400);
    expect((await t.pool.query(`select count(*)::int as n from stock_units`)).rows[0].n).toBe(before);
    // Сбой внутри транзакции приёмки (рулон с неверным весом) откатывает и статус, и рулоны
    const r = await receipt(g, ['100', '200']).expect(201);
    const units = (await wh().get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].units;
    await t.pool.query(`alter table stock_units add constraint test_fail check (current_weight_kg <> 200) not valid`);
    try {
      const res = await wh()
        .post(`/api/stock/receipts/${r.body.id}/confirm`)
        .send({ lines: [{ unitId: units[0].id, actualKg: '100' }, { unitId: units[1].id, actualKg: '200' }] });
      expect(res.status).toBe(500);
    } finally {
      await t.pool.query(`alter table stock_units drop constraint test_fail`);
    }
    const after = (await wh().get(`/api/stock/receipts/${r.body.id}`)).body;
    expect(after.status).toBe('awaiting');
    expect(after.groups[0].units.map((u: { state: string }) => u.state)).toEqual(['pending', 'pending']);
    const { rows } = await t.pool.query(`select count(*)::int as n from stock_movements m join stock_units u on u.id = m.unit_id where u.receipt_id = $1`, [r.body.id]);
    expect(rows[0].n).toBe(0);
    // После сбоя приёмку можно повторить
    await wh().post(`/api/stock/receipts/${r.body.id}/confirm`).send({ lines: [{ unitId: units[0].id, actualKg: '100' }, { unitId: units[1].id, actualKg: '200' }] }).expect(204);
  });

  it('много сотрудников одновременно: остатки сходятся с историей каждого рулона', async () => {
    const g = await product();
    const ids = await inStock(g, ['500', '510', '520', '530', '540', '550']);
    const { lineId } = await workshopOrder(agents.manager, clientId, g);
    const lineIds = [lineId];
    await Promise.allSettled([
      agents.cutter.post(`/api/stock/cutter/${ids[0]}/take`).send({ lineIds }),
      cutter2.post(`/api/stock/cutter/${ids[0]}/take`).send({ lineIds }),
      cutter2.post(`/api/stock/cutter/${ids[1]}/take`).send({ lineIds }),
      svc.reserveUnits(ctxOf(users.manager), { unitIds: [ids[1]!, ids[2]!], expiresAt: future(), orderRef: null, note: null, idempotencyKey: null }, null),
      svc.reserveUnits(ctxOf(users.chief_manager), { unitIds: [ids[2]!, ids[3]!], expiresAt: future(), orderRef: null, note: null, idempotencyKey: null }, null),
      svc.reserveWeight(ctxOf(users.manager), { ...g, weightTenths: 10_000, expiresAt: future(), orderRef: null, note: null, idempotencyKey: null }, null),
      wh().post('/api/stock/corrections').send({ unitId: ids[4], newKg: '539', reason: 'Сверка' }),
    ]);
    // Остаток каждого рулона = последнему движению = сумме движений
    const { rows } = await t.pool.query(
      `select u.number, u.current_weight_kg::text as cur,
              coalesce((select sum(delta_kg) from stock_movements m where m.unit_id = u.id), 0)::text as sum
         from stock_units u where u.product_id = $1`,
      [g.productId],
    );
    for (const r of rows) expect(Number(r.cur), r.number).toBe(Number(r.sum));
    const s = (await row(g))!;
    const total = Number(s.totalKg);
    expect(Number(s.freeKg)).toBe(total - Number(s.reservedUnitsKg) - Number(s.reservedWeightKg));
    expect(Number(s.freeKg)).toBeGreaterThanOrEqual(0);
  });

  // ---------- Права ----------

  const CAN: Record<Role, { view: boolean; enter: boolean; confirm: boolean; issue: boolean; adjust: boolean; cut: boolean }> = {
    owner: { view: true, enter: true, confirm: false, issue: false, adjust: false, cut: false },
    chief_manager: { view: true, enter: true, confirm: false, issue: false, adjust: false, cut: false },
    manager: { view: true, enter: false, confirm: false, issue: false, adjust: false, cut: false },
    cashier: { view: true, enter: false, confirm: false, issue: false, adjust: false, cut: false },
    accountant: { view: true, enter: false, confirm: false, issue: false, adjust: false, cut: false },
    warehouse: { view: true, enter: false, confirm: true, issue: true, adjust: true, cut: false },
    cutter: { view: false, enter: false, confirm: false, issue: false, adjust: false, cut: true },
  };

  it.each(ROLES)('%s: права на складские операции (раздел 8 ТЗ)', async (role) => {
    const g = await product();
    const [id] = await inStock(g, ['300']);
    const a = agents[role];
    const can = CAN[role];
    expect((await a.get('/api/stock')).status).toBe(can.view ? 200 : 403);
    expect((await receipt(g, ['10'], [], {}).then(() => a.post('/api/stock/receipts').send({ groups: [{ ...g, units: [{ weightKg: '10' }] }] }))).status).toBe(can.enter ? 201 : 403);
    const pending = await receipt(g, ['20']).expect(201);
    const pu = (await gm().get(`/api/stock/receipts/${pending.body.id}`)).body.groups[0].units[0];
    expect((await a.post(`/api/stock/receipts/${pending.body.id}/confirm`).send({ lines: [{ unitId: pu.id, actualKg: '20' }] })).status).toBe(can.confirm ? 204 : 403);
    expect((await a.post('/api/stock/corrections').send({ unitId: id, newKg: '299', reason: 'Сверка' })).status).toBe(can.adjust ? 201 : 403);
    const { lineId } = await workshopOrder(agents.manager, clientId, g);
    expect((await a.post(`/api/stock/cutter/${id}/take`).send({ lineIds: [lineId] })).status).toBe(can.cut ? 204 : 403);
    const resId = await svc.reserveUnits(ctxOf(users.manager), { unitIds: [pu.id], expiresAt: future(), orderRef: null, note: null, idempotencyKey: null }, null).catch(() => null);
    if (resId) expect((await a.post(`/api/stock/reservations/${resId}/issue`)).status).toBe(can.issue ? 204 : 403);
  });
});
