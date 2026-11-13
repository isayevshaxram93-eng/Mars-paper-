import { ROLES, type Role, sheetsWeightRaw, sumSheets } from '@mars/shared';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addClient } from './clients-helpers';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { TEST_DRIVER, issueByWaybill, pricedProduct, sheetsLine, payAll } from './orders-helpers';

type G = { productId: string; formatId: string };

/**
 * Заказы (ТЗ 1.1, разделы 3.4, 4, 7; решения З6-1…З6-6). Все данные вымышленные.
 * Главная проверка — связь «расход рулона → резерв заказа → вес листов»: без двойного
 * списания, без отрицательных остатков и без ошибочного снятия чужих резервов.
 */
describe('заказы', () => {
  let t: TestApp;
  const agents = {} as Record<Role, Agent>;
  const users = {} as Record<Role, CreatedUser>;
  let manager2: Agent;
  let manager2User: CreatedUser;
  let clientId: string;
  let client2Id: string;

  const gm = () => agents.chief_manager;
  const mgr = () => agents.manager;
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
    manager2User = await createUser(t.pool, 'manager');
    manager2 = await loginAs(t.app, manager2User.login, PASSWORD);
    clientId = await addClient(gm(), users.manager.id);
    client2Id = await addClient(gm(), manager2User.id);
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
  });

  /** Рулоны на складе: поступление и приёмка без расхождений. */
  async function inStock(g: G, weights: string[]) {
    const r = await gm()
      .post('/api/stock/receipts')
      .send({ groups: [{ ...g, units: weights.map((w) => ({ weightKg: w })) }] })
      .expect(201);
    const units = (await wh().get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await wh()
      .post(`/api/stock/receipts/${r.body.id}/confirm`)
      .send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) })
      .expect(204);
    return units.map((u) => u.id);
  }
  async function row(g: G) {
    const list = (await gm().get('/api/stock').expect(200)).body as Array<G & Record<string, unknown>>;
    return list.find((r) => r.productId === g.productId && r.formatId === g.formatId) as Record<string, string> | undefined;
  }
  const order = (id: string, who: Agent = gm()) => who.get(`/api/orders/${id}`).expect(200).then((r) => r.body);
  function place(body: Record<string, unknown>, who: Agent = mgr()) {
    return who.post('/api/orders').send({ clientId, ...body });
  }
  async function workshop(g: G, sheets: number, w = '62', l = '100') {
    const o = await place({ lines: [sheetsLine(g, sheets, w, l)] }).expect(201);
    await mgr().post(`/api/orders/${o.body.id}/workshop`).expect(204);
    const v = await order(o.body.id);
    return { id: o.body.id as string, lineId: v.lines[0].id as string };
  }
  const take = (unitId: string, lineIds: string[]) => cut().post(`/api/stock/cutter/${unitId}/take`).send({ lineIds });
  const remainder = (unitId: string, kg: string) => cut().post(`/api/stock/cutter/${unitId}/remainder`).send({ remainderKg: kg });
  async function hold(lineId: string) {
    const { rows } = await t.pool.query(`select r.weight_kg::text as kg, r.status from order_lines l join reservations r on r.id = l.reservation_id where l.id = $1`, [lineId]);
    return rows[0] as { kg: string; status: string };
  }

  // ---------- Оформление и расчёты ----------

  it('целые рулоны: программа подбирает самые давние, сумма — по весу, целые сумы (З6-5, Ц4-2)', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 12_345 });
    const ids = await inStock(g, ['612.3', '598', '640.5']);
    const o = await place({ lines: [{ kind: 'rolls', ...g, count: 2 }] }).expect(201);
    const v = await order(o.body.id);
    expect(v.number).toMatch(/^Z-\d{6}$/);
    expect(v.status).toBe('ready');
    expect(v.lines[0].units.map((u: { id: string }) => u.id)).toEqual([ids[0], ids[1]]);
    // 1 210,3 кг × 12 345 = 14 941 153,5 → 14 941 154 сум (половина — вверх)
    expect(v.lines[0]).toMatchObject({ pick: 'auto', weightKg: '1210.3', price: 12_345, sum: 14_941_154 });
    expect(v.total).toBe(14_941_154);
    // Срок резерва по умолчанию — 3 дня (З6-1)
    const days = (new Date(v.reserveUntil).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(2.9);
    expect(days).toBeLessThanOrEqual(3);
    expect(await row(g)).toMatchObject({ reservedUnitsKg: '1210.3', freeKg: '640.5' });
  });

  it('конкретные рулоны, листы на резку и пачки из Китая в одном заказе (№51, №1, Ц4-3)', async () => {
    const paper = await pricedProduct(gm(), 'roll_paper', { basePrice: 14_700 });
    const china = await pricedProduct(gm(), 'china_sheets', { basePrice: 310_000, maxDiscount: 10_000 });
    const lam = await pricedProduct(gm(), 'laminate', { basePrice: 40_000 });
    await inStock(paper, ['900', '850']);
    const packs = await inStock(china, ['25', '25', '25']);
    const [lamRoll] = await inStock(lam, ['35.4']);
    const o = await place({
      reserveDays: 7,
      lines: [
        sheetsLine(paper, 5000, '62', '104'),
        { kind: 'packs', ...china, count: 2, discount: 5_000 },
        { kind: 'rolls', ...lam, unitIds: [lamRoll] },
      ],
    }).expect(201);
    const v = await order(o.body.id);
    const [sh, pk, lr] = v.lines;
    // 62 × 104 см, 230 г/м², 5 000 листов = 741,520 кг; резерв 741,5 кг
    // ВР-2: к оплате 741,52 → 742 кг; 742 × 14 700 = 10 907 400 сум (без +0,75 %)
    expect(sh).toMatchObject({ kind: 'sheets', theoreticalKg: '741.520', billedKg: '742.000', exactKg: '741.520', priceKind: 'cut', billedSheets: 5000, factState: 'none', reservedKg: '741.5', sum: 10_907_400 });
    expect(pk).toMatchObject({ kind: 'packs', unitCount: 2, price: 305_000, sum: 610_000, needsApproval: false });
    expect(packs).toContain(pk.units[0].id);
    expect(lr).toMatchObject({ pick: 'manual', weightKg: '35.4', sum: 1_416_000 });
    expect(v.total).toBe(10_907_400 + 610_000 + 1_416_000);
    expect(v.status).toBe('placed'); // есть листы — ждут передачи в цех
    expect((await row(paper))!).toMatchObject({ reservedWeightKg: '741.5', availableForSheetsKg: '1008.5' });
    // Неверный срок резерва — только 1, 3 или 7 дней (З6-1)
    await place({ reserveDays: 2, lines: [{ kind: 'rolls', ...lam, count: 1 }] }).expect(400);
    // Лист шире рулона не режут
    await place({ lines: [sheetsLine(paper, 10, '70', '100')] }).expect(400);
  });

  it('два менеджера одновременно оформляют заказ на один рулон — заказ один (T-30)', async () => {
    const g = await pricedProduct(gm());
    const [id] = await inStock(g, ['700']);
    const res = await Promise.all([
      place({ lines: [{ kind: 'rolls', ...g, unitIds: [id] }] }),
      gm().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [id] }] }),
    ]);
    expect(res.map((r) => r.status).sort()).toEqual([201, 409]);
    // Листы 62×104 см: из 1 000 кг двое просят по 624,1 кг — второй получает «Доступно только 375,9 кг»
    const g2 = await pricedProduct(gm());
    await inStock(g2, ['1000']);
    const two = await Promise.all([place({ lines: [sheetsLine(g2, 4208)] }), manager2.post('/api/orders').send({ clientId: client2Id, lines: [sheetsLine(g2, 4208)] })]);
    expect(two.map((r) => r.status).sort()).toEqual([201, 409]);
    const lost = two.find((r) => r.status === 409)!;
    expect(lost.body).toMatchObject({ code: 'NOT_ENOUGH' });
    expect(lost.body.fields.availableKg).toBe("375.9");
  });

  it('повторное нажатие «Сохранить» не создаёт второй заказ и второй резерв (T-32)', async () => {
    const g = await pricedProduct(gm());
    await inStock(g, ['500', '500']);
    const key = randomUUID();
    const body = { idempotencyKey: key, lines: [{ kind: 'rolls', ...g, count: 1 }] };
    const [a, b] = await Promise.all([place(body), place(body)]);
    expect(a.body.id).toBe(b.body.id);
    const { rows } = await t.pool.query(`select count(*)::int as n from orders where idempotency_key = $1`, [key]);
    expect(rows[0].n).toBe(1);
    expect((await row(g))!.reservedUnitsKg).toBe('500.0');
  });

  it('ошибка посреди оформления: ни заказа, ни резервов (одна транзакция)', async () => {
    const g = await pricedProduct(gm());
    await inStock(g, ['500']);
    const before = (await t.pool.query(`select count(*)::int as n from orders`)).rows[0].n;
    // Вторая позиция просит больше, чем есть
    await place({ lines: [{ kind: 'rolls', ...g, count: 1 }, sheetsLine(g, 5000)] }).expect(409);
    expect((await t.pool.query(`select count(*)::int as n from orders`)).rows[0].n).toBe(before);
    expect((await row(g))!).toMatchObject({ freeKg: '500.0', reservedUnitsKg: '0.0' });
  });

  // ---------- Скидки и согласование ----------

  it('цена ниже порога — только по запросу главному менеджеру (№57, Ц4-1)', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 15_000, maxDiscount: 500, minPrice: 14_600 });
    await inStock(g, ['500', '500', '500', '500']);
    // В пределах лимита: 15 000 − 400 = 14 600 — без запроса
    const ok = await place({ lines: [{ kind: 'rolls', ...g, count: 1, discount: 400 }] }).expect(201);
    expect((await order(ok.body.id)).approval).toBe('none');
    // Ниже минимальной цены — запрос, бумага всё равно зарезервирована (раздел 7 ТЗ)
    const low = await place({ lines: [sheetsLine(g, 100), { kind: 'rolls', ...g, count: 1, discount: 450 }] }).expect(201);
    let v = await order(low.body.id);
    expect(v).toMatchObject({ approval: 'pending', status: 'placed' });
    expect(v.lines[1]).toMatchObject({ needsApproval: true, price: 14_550 });
    expect(v.lines[1].reservedKg).toBe('500.0');
    await mgr().post(`/api/orders/${low.body.id}/workshop`).expect(400); // до одобрения в цех нельзя
    await mgr().post(`/api/orders/${low.body.id}/approval`).send({ approve: true }).expect(403); // менеджер не решает
    const att = (await gm().get('/api/orders/attention').expect(200)).body;
    expect(att.approvals.some((a: { orderId: string; kind: string }) => a.orderId === low.body.id && a.kind === 'price')).toBe(true);
    await gm().post(`/api/orders/${low.body.id}/approval`).send({ approve: true, note: 'Постоянный клиент' }).expect(204);
    await gm().post(`/api/orders/${low.body.id}/approval`).send({ approve: true }).expect(409); // уже решено
    v = await order(low.body.id);
    expect(v.approval).toBe('approved');
    await mgr().post(`/api/orders/${low.body.id}/workshop`).expect(204);
    // Главный менеджер продаёт ниже порога без запроса
    const own = await gm().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, count: 1, discount: 450 }] }).expect(201);
    expect((await order(own.body.id)).approval).toBe('none');
  });

  it('отказ в согласовании: менеджер меняет цену — запрос не нужен; одобренная цена при изменении сохраняется', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 15_000, maxDiscount: 500 });
    await inStock(g, ['400', '400']);
    const o = await place({ lines: [{ kind: 'rolls', ...g, count: 1, discount: 900 }] }).expect(201);
    await gm().post(`/api/orders/${o.body.id}/approval`).send({ approve: false, note: 'Слишком большая скидка' }).expect(204);
    let v = await order(o.body.id);
    expect(v).toMatchObject({ approval: 'rejected', approvalNote: 'Слишком большая скидка' });
    expect((await mgr().get('/api/orders/attention')).body.rejected).toBeGreaterThanOrEqual(1);
    await mgr()
      .put(`/api/orders/${o.body.id}`)
      .send({ version: v.version, lines: [{ id: v.lines[0].id, kind: 'rolls', ...g, count: 1, discount: 300 }] })
      .expect(204);
    v = await order(o.body.id);
    expect(v).toMatchObject({ approval: 'none', status: 'ready' });
  });

  // ---------- Изменение, отмена, цены в заказе ----------

  it('изменение заказа: резерв пересчитывается, цена в заказе не меняется (№94), одновременное изменение — конфликт', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000, maxDiscount: 100 });
    await inStock(g, ['300', '310', '320']);
    const o = await place({ lines: [{ kind: 'rolls', ...g, count: 1 }] }).expect(201);
    let v = await order(o.body.id);
    // Цена в каталоге выросла — в оформленном заказе прежняя
    const entry = (await t.pool.query(`select id::text from price_entries where product_id = $1 order by id desc limit 1`, [g.productId])).rows[0].id;
    await gm().post(`/api/catalog/products/${g.productId}/prices`).send({ formatId: null, basePrice: 11_000, maxDiscount: 100, expectedEntryId: entry }).expect(201);
    const body = { version: v.version, lines: [{ id: v.lines[0].id, kind: 'rolls', ...g, count: 2 }] };
    const [a, b] = await Promise.all([mgr().put(`/api/orders/${o.body.id}`).send(body), mgr().put(`/api/orders/${o.body.id}`).send(body)]);
    expect([a.status, b.status].sort()).toEqual([204, 409]);
    v = await order(o.body.id);
    expect(v.lines).toHaveLength(1);
    expect(v.lines[0]).toMatchObject({ price: 10_000, weightKg: '610.0', sum: 6_100_000 });
    expect((await row(g))!).toMatchObject({ reservedUnitsKg: '610.0', freeKg: '320.0' });
    expect(v.events.map((e: { type: string }) => e.type)).toEqual(['updated', 'created']);
    // Отмена с причиной: рулоны свободны, заказ не удаляется (№84)
    await mgr().post(`/api/orders/${o.body.id}/cancel`).send({ reason: '' }).expect(400);
    await mgr().post(`/api/orders/${o.body.id}/cancel`).send({ reason: 'Клиент передумал' }).expect(204);
    v = await order(o.body.id);
    expect(v).toMatchObject({ status: 'cancelled', cancelReason: 'Клиент передумал' });
    expect((await row(g))!).toMatchObject({ reservedUnitsKg: '0.0', freeKg: '930.0' });
    await mgr().put(`/api/orders/${o.body.id}`).send({ ...body, version: v.version }).expect(400);
    await expect(t.pool.query(`delete from orders where id = $1`, [o.body.id])).rejects.toThrow(/нельзя/);
    await expect(t.pool.query(`update order_events set type = 'x' where order_id = $1`, [o.body.id])).rejects.toThrow(/нельзя/);
  });

  // ---------- Срок резерва (З6-1, З6-6) ----------

  it('просроченный резерв держит бумагу и виден главному менеджеру; в цеху срока нет (З6-1, З6-6)', async () => {
    const g = await pricedProduct(gm());
    await inStock(g, ['500', '600']);
    const rolls = await place({ reserveDays: 1, lines: [{ kind: 'rolls', ...g, count: 1 }] }).expect(201);
    const sheets = await place({ reserveDays: 1, lines: [sheetsLine(g, 100)] }).expect(201);
    await t.pool.query(`update reservations set expires_at = now() - interval '1 hour' where order_id = any($1::uuid[])`, [[rolls.body.id, sheets.body.id]]);
    let att = (await gm().get('/api/orders/attention')).body;
    const expired = att.expired.map((e: { orderId: string }) => e.orderId);
    expect(expired).toEqual(expect.arrayContaining([rolls.body.id, sheets.body.id]));
    expect((await order(rolls.body.id)).reserveExpired).toBe(true);
    expect((await row(g))!.reservedUnitsKg).toBe('500.0'); // бумага по-прежнему в резерве
    // Резерв заказа нельзя снять отдельно от заказа
    const resId = (await t.pool.query(`select id from reservations where order_id = $1`, [rolls.body.id])).rows[0].id;
    await gm().post(`/api/stock/reservations/${resId}/cancel`).send({ reason: 'Срок' }).expect(400);
    // Главный менеджер продлевает; менеджер — нет
    await mgr().post(`/api/orders/${rolls.body.id}/extend`).send({ days: 3 }).expect(403);
    await gm().post(`/api/orders/${rolls.body.id}/extend`).send({ days: 3 }).expect(204);
    // Передан в цех — срок не действует, в списке просроченных заказа нет
    await mgr().post(`/api/orders/${sheets.body.id}/workshop`).expect(204);
    att = (await gm().get('/api/orders/attention')).body;
    expect(att.expired.map((e: { orderId: string }) => e.orderId)).not.toContain(rolls.body.id);
    expect(att.expired.map((e: { orderId: string }) => e.orderId)).not.toContain(sheets.body.id);
    expect((await order(sheets.body.id)).reserveUntil).toBeNull();
    const { rows } = await t.pool.query(`select expires_at from reservations where order_id = $1`, [sheets.body.id]);
    expect(rows[0].expires_at).toBeNull();
  });

  // ---------- Резка и списание (З6-2…З6-4) ----------

  it('пример владельца: 800 кг до резки, остаток 295 кг → расход 505 кг; резерв заказа закрыт, двойного списания нет', async () => {
    const g = await pricedProduct(gm());
    const [roll] = await inStock(g, ['800']);
    const a = await workshop(g, 3506); // 499,956 кг → резерв 500,0 кг
    const b = await workshop(g, 2104); // 300,030 кг → резерв 300,0 кг
    expect((await row(g))!.availableForSheetsKg).toBe('0.0');
    // Резчик видит только заказы «Передан в цех» и берёт рулон под заказ А (З6-3)
    const view = (await cut().get('/api/stock/cutter')).body;
    const grp = view.groups.find((x: G) => x.productId === g.productId);
    expect(grp.orders.map((o: { lineId: string }) => o.lineId)).toEqual(expect.arrayContaining([a.lineId, b.lineId]));
    await take(roll!, []).expect(400); // без заказа рулон не взять
    await take(roll!, [a.lineId]).expect(204);
    expect((await row(g))!).toMatchObject({ cuttingKg: '800.0', availableForSheetsKg: '0.0' });
    const res = await remainder(roll!, '295').expect(200);
    expect(res.body).toEqual({ usedKg: '505.0', extraKg: '5.0' });
    // Склад обновлён без подтверждения: рулон 295 кг под тем же номером
    const unit = (await gm().get(`/api/stock/units/${roll}`)).body;
    expect(unit).toMatchObject({ state: 'free', currentKg: '295.0' });
    expect(unit.movements[0]).toMatchObject({ type: 'cut_return', deltaKg: '-505.0' });
    // Резерв А закрыт расходом (500 кг), резерв Б не тронут (300 кг)
    expect(await hold(a.lineId)).toMatchObject({ kg: '0.0', status: 'active' });
    expect(await hold(b.lineId)).toMatchObject({ kg: '300.0', status: 'active' });
    // Нехватка 5 кг у заказа Б (З6-4): видна главному менеджеру, новые заказы невозможны
    expect((await row(g))!.availableForSheetsKg).toBe('-5.0');
    const att = (await gm().get('/api/orders/attention')).body;
    const sh = att.shortages.find((s: { orders: Array<{ orderId: string }> }) => s.orders.some((o) => o.orderId === b.id));
    expect(sh).toMatchObject({ shortageKg: '5.0', orders: [{ orderId: b.id, shortageKg: '5.0' }] });
    expect((await order(b.id)).lines[0].shortageKg).toBe('5.0');
    expect((await order(a.id)).lines[0].shortageKg).toBeNull();
    await place({ lines: [sheetsLine(g, 10)] }).expect(409);
    await place({ lines: [{ kind: 'rolls', ...g, count: 1 }] }).expect(409);
    // Резчик вводит вес и количество листов А (Л-5): 3550 листов в допуске ±100 — сумма по факту (Л-6)
    const before = await order(a.id);
    const want = sumSheets(sheetsWeightRaw('62', '100', 230, 3550), 15_000);
    await cut().post(`/api/orders/${a.id}/lines/${a.lineId}/fact`).send({ actualKg: '507,5', actualSheets: 3550 }).expect(200);
    const after = await order(a.id);
    expect(after.status).toBe('ready');
    expect(after.lines[0]).toMatchObject({ actualKg: '507.5', actualSheets: 3550, billedSheets: 3550, factState: 'ok', sum: want });
    expect(after.total).not.toBe(before.total);
    expect(after.events[0]).toMatchObject({ type: 'fact', data: { kg: '507.5', sheets: 3550, state: 'ok', sumBefore: before.lines[0].sum, sum: want } });
    expect(after.lines[0].cuts[0]).toMatchObject({ usedKg: '505.0', shareKg: '500.0' });
    expect(await hold(a.lineId)).toMatchObject({ status: 'done' });
    // Итог: бумага списана один раз — только с рулона
    expect((await row(g))!).toMatchObject({ totalKg: '295.0', reservedWeightKg: '300.0', availableForSheetsKg: '-5.0' });
    // Доля расхода записана один раз — переписать её нельзя
    await expect(t.pool.query(`update roll_cut_lines set share_kg = 1 where line_id = $1`, [a.lineId])).rejects.toThrow(/уже записана/);
  });

  it('вес листов введён раньше остатка (раздел 4.3): доступный остаток ни на одном шаге не завышается', async () => {
    const g = await pricedProduct(gm());
    const [roll] = await inStock(g, ['1000']);
    const c = await workshop(g, 2805); // 400,0 кг
    await take(roll!, [c.lineId]).expect(204);
    expect((await row(g))!.availableForSheetsKg).toBe('600.0');
    // Резчик ввёл 402 кг, пока рулон ещё в резке: резерв = 402 кг (временное списание)
    await cut().post(`/api/orders/${c.id}/lines/${c.lineId}/fact`).send({ actualKg: '402', actualSheets: 2805 }).expect(200);
    expect(await hold(c.lineId)).toMatchObject({ kg: '402.0', status: 'active' });
    expect((await row(g))!.availableForSheetsKg).toBe('598.0');
    // Резчик вводит остаток 590: расход 410 кг; резерв снят, остаток = 590
    await remainder(roll!, '590').expect(200);
    expect(await hold(c.lineId)).toMatchObject({ status: 'done' });
    expect((await row(g))!).toMatchObject({ totalKg: '590.0', reservedWeightKg: '0.0', availableForSheetsKg: '590.0' });
  });

  it('остаток введён раньше веса листов; два заказа из одного рулона; один заказ из двух рулонов (№128–130)', async () => {
    const g = await pricedProduct(gm());
    const [r1, r2, r3] = await inStock(g, ['600', '500', '400']);
    const d = await workshop(g, 1403); // 200,1 кг
    const e = await workshop(g, 701); // 100,0 кг
    const f = await workshop(g, 4909); // 700,0 кг
    expect((await row(g))!.availableForSheetsKg).toBe('499.9');
    // Два заказа из одного рулона: расход делится по резервам, остальное — сверх резерва
    await take(r1!, [d.lineId, e.lineId]).expect(204);
    expect((await remainder(r1!, '289.9').expect(200)).body).toEqual({ usedKg: '310.1', extraKg: '10.0' });
    expect(await hold(d.lineId)).toMatchObject({ kg: '0.0' });
    expect(await hold(e.lineId)).toMatchObject({ kg: '0.0' });
    // Вес вводят после остатка — резерв не возвращается
    await cut().post(`/api/orders/${d.id}/lines/${d.lineId}/fact`).send({ actualKg: '201.5', actualSheets: 1403 }).expect(200);
    expect(await hold(d.lineId)).toMatchObject({ status: 'done' });
    // Один заказ из двух рулонов: первый рулон закончился посередине
    await take(r2!, [f.lineId]).expect(204);
    await remainder(r2!, '0').expect(200);
    expect(await hold(f.lineId)).toMatchObject({ kg: '200.0', status: 'active' });
    expect((await gm().get(`/api/stock/units/${r2}`)).body.state).toBe('used_up');
    await take(r3!, [f.lineId]).expect(204);
    await remainder(r3!, '190').expect(200);
    expect(await hold(f.lineId)).toMatchObject({ kg: '0.0' });
    const fv = await order(f.id);
    expect(fv.lines[0].cuts.map((c: { shareKg: string }) => c.shareKg)).toEqual(['500.0', '200.0']);
    // Сверка: на складе ровно то, что осталось на рулонах; ни один остаток не отрицательный
    expect((await row(g))!).toMatchObject({ totalKg: '479.9', reservedWeightKg: '0.0', availableForSheetsKg: '479.9' });
    const { rows } = await t.pool.query(`select count(*)::int as n from stock_units where current_weight_kg < 0 or (product_id = $1 and current_weight_kg <> (select coalesce(sum(delta_kg), 0) from stock_movements m where m.unit_id = stock_units.id))`, [g.productId]);
    expect(rows[0].n).toBe(0);
  });

  it('заказ в цеху: менеджер просит изменение, главный менеджер возвращает до начала резки (Р-09, №137); отмена во время резки держит резерв до остатка', async () => {
    const g = await pricedProduct(gm());
    const [roll] = await inStock(g, ['900']);
    const o = await workshop(g, 1000); // 142,6 кг
    await mgr().post(`/api/orders/${o.id}/cancel`).send({ reason: 'Клиент передумал' }).expect(400);
    const version = (await order(o.id)).version;
    await mgr().put(`/api/orders/${o.id}`).send({ version, lines: [sheetsLine(g, 10)] }).expect(400);
    await mgr().post(`/api/orders/${o.id}/change-request`).send({ reason: 'Клиент хочет 2000 листов' }).expect(204);
    await mgr().post(`/api/orders/${o.id}/change-request`).send({ reason: 'ещё раз' }).expect(409);
    expect((await gm().get('/api/orders/attention')).body.approvals.some((a: { orderId: string; kind: string }) => a.orderId === o.id && a.kind === 'change')).toBe(true);
    await gm().post(`/api/orders/${o.id}/change-request/decide`).send({ decision: 'return' }).expect(204);
    let v = await order(o.id);
    expect(v.status).toBe('placed');
    expect(v.reserveUntil).not.toBeNull();
    // Снова в цех, резчик взял рулон — вернуть уже нельзя
    await mgr().post(`/api/orders/${o.id}/workshop`).expect(204);
    await take(roll!, [o.lineId]).expect(204);
    await gm().post(`/api/orders/${o.id}/workshop/return`).expect(400);
    // Главный менеджер отменяет заказ во время резки: «Отменяется» (docs/26), резерв держится, пока рулон в резке
    await gm().post(`/api/orders/${o.id}/cancel`).send({ reason: 'Клиент отказался' }).expect(204);
    expect((await order(o.id)).status).toBe('cancelling');
    expect(await hold(o.lineId)).toMatchObject({ kg: '142.6', status: 'active' });
    expect((await row(g))!.availableForSheetsKg).toBe('757.4');
    await remainder(roll!, '800').expect(200);
    expect(await hold(o.lineId)).toMatchObject({ status: 'cancelled' });
    expect((await row(g))!).toMatchObject({ totalKg: '800.0', availableForSheetsKg: '800.0' });
    // Резчик сдаёт нарезанное (100 кг ≈ 701 л. 62×100), ГМ завершает отмену — листы на склад готовых
    await cut().post(`/api/orders/${o.id}/lines/${o.lineId}/fact`).send({ actualKg: '100.0', actualSheets: 701 }).expect(200);
    await gm().post(`/api/orders/${o.id}/cancel/finish`).expect(204);
    v = await order(o.id);
    expect(v.status).toBe('cancelled');
    const { rows: made } = await t.pool.query(`select source, sheets from sheet_batches where line_id = $1`, [o.lineId]);
    expect(made).toEqual([{ source: 'cancelled', sheets: 701 }]);
  });

  it('после цеха заказ меняет и отменяет только главный менеджер: второй резерв на разрезанную бумагу невозможен (Р-09)', async () => {
    const g = await pricedProduct(gm());
    const [roll] = await inStock(g, ['500']);
    const o = await workshop(g, 1000); // 142,6 кг
    await take(roll!, [o.lineId]).expect(204);
    await remainder(roll!, '355').expect(200);
    await cut().post(`/api/orders/${o.id}/lines/${o.lineId}/fact`).send({ actualKg: '143', actualSheets: 1000 }).expect(200);
    const v = await order(o.id, mgr());
    expect(v.status).toBe('ready');
    expect(v.can).toMatchObject({ edit: false, cancel: false, requestChange: true });
    await mgr().put(`/api/orders/${o.id}`).send({ version: v.version, lines: [sheetsLine(g, 1000)] }).expect(400);
    await mgr().post(`/api/orders/${o.id}/cancel`).send({ reason: 'Клиент передумал' }).expect(400);
    expect((await row(g))!).toMatchObject({ totalKg: '355.0', reservedWeightKg: '0.0', availableForSheetsKg: '355.0' });
    await mgr().post(`/api/orders/${o.id}/change-request`).send({ reason: 'Клиент отказался от листов' }).expect(204);
    await gm().post(`/api/orders/${o.id}/change-request/decide`).send({ decision: 'cancel' }).expect(204);
    expect((await order(o.id)).status).toBe('cancelled');
    // Отмена разрезанного заказа не возвращает бумагу на рулон: остаток тот же
    expect((await row(g))!).toMatchObject({ totalKg: '355.0', availableForSheetsKg: '355.0' });
  });

  // ---------- Выдача ----------

  it('выдача: склад меняет рулон на другой того же формата, выдаёт частями; двойная выдача невозможна (З6-5, T-34)', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: 10_000 });
    const [a, b, c] = await inStock(g, ['500', '510', '520']);
    const sheets = await pricedProduct(gm());
    const [sroll] = await inStock(sheets, ['800']);
    const o = await place({ lines: [{ kind: 'rolls', ...g, count: 1 }, sheetsLine(sheets, 700)] }).expect(201);
    await mgr().post(`/api/orders/${o.body.id}/workshop`).expect(204);
    let v = await order(o.body.id);
    const [rl, sl] = v.lines;
    expect(rl.units[0].id).toBe(a);
    // Склад видит только заказы, готовые к выдаче
    expect((await wh().get('/api/orders/issue')).body.some((x: { id: string }) => x.id === o.body.id)).toBe(false);
    await take(sroll!, [sl.id]).expect(204);
    await remainder(sroll!, '700').expect(200);
    await cut().post(`/api/orders/${o.body.id}/lines/${sl.id}/fact`).send({ actualKg: '104.5', actualSheets: 700 }).expect(200);
    const list = (await wh().get('/api/orders/issue').expect(200)).body;
    const mine = list.find((x: { id: string }) => x.id === o.body.id);
    expect(mine).toBeDefined();
    expect(JSON.stringify(mine)).not.toMatch(/"sum"|"price"/); // склад не видит деньги
    // Замена рулона: занятый — нельзя; свободный того же формата — сумма по новому весу
    await wh().post(`/api/orders/${o.body.id}/lines/${rl.id}/swap`).send({ fromUnitId: a, toUnitId: sroll }).expect(400);
    await wh().post(`/api/orders/${o.body.id}/lines/${rl.id}/swap`).send({ fromUnitId: a, toUnitId: c }).expect(204);
    v = await order(o.body.id);
    expect(v.lines[0]).toMatchObject({ weightKg: '520.0', sum: 5_200_000 });
    expect(v.events[0]).toMatchObject({ type: 'unit_swapped' });
    await payAll(agents.cashier, clientId); // Ф8-2: выдаётся оплаченное
    // Частичная выдача по накладной (У9-5): сначала рулон; одновременно двое на складе — выдаётся один раз (T-34)
    const wb = await mgr().post('/api/waybills').send({ lineIds: [rl.id], driver: TEST_DRIVER }).expect(201);
    // После оформления накладной склад рулон не меняет (У9-19)
    await wh().post(`/api/orders/${o.body.id}/lines/${rl.id}/swap`).send({ fromUnitId: c, toUnitId: a }).expect(409);
    const wh2 = await loginAs(t.app, (await createUser(t.pool, 'warehouse')).login, PASSWORD);
    const [x, y] = await Promise.all([
      wh().post(`/api/waybills/${wb.body.id}/issue`).send({ signedCopy: true }),
      wh2.post(`/api/waybills/${wb.body.id}/issue`).send({ signedCopy: true }),
    ]);
    expect([x.status, y.status].sort()).toEqual([204, 409]);
    expect((await order(o.body.id)).status).toBe('partially_issued');
    expect((await gm().get(`/api/stock/units/${c}`)).body).toMatchObject({ state: 'issued', currentKg: '0.0' });
    expect((await gm().get(`/api/stock/units/${a}`)).body.state).toBe('free');
    expect((await issueByWaybill(mgr(), wh(), o.body.id, [sl.id])).status).toBe(204);
    v = await order(o.body.id);
    // Полная выдача сразу закрывает заказ (У9-8)
    expect(v.status).toBe('closed');
    expect(v.lines[0].units).toEqual([expect.objectContaining({ id: c, weightKg: '520.0', state: 'issued' })]);
    await mgr().post(`/api/orders/${o.body.id}/cancel`).send({ reason: 'Поздно' }).expect(409);
    expect(b).toBeDefined();
  });

  // ---------- Права и видимость ----------

  it('менеджер видит и меняет только свои заказы; чужой клиент — после разового разрешения, один заказ (К3-2)', async () => {
    const g = await pricedProduct(gm());
    await inStock(g, ['300', '300', '300']);
    const o = await place({ lines: [{ kind: 'rolls', ...g, count: 1 }] }).expect(201);
    await manager2.get(`/api/orders/${o.body.id}`).expect(404);
    await manager2.post(`/api/orders/${o.body.id}/cancel`).send({ reason: 'Чужой заказ' }).expect(404);
    expect((await manager2.get('/api/orders')).body.some((r: { id: string }) => r.id === o.body.id)).toBe(false);
    // Чужой клиент без разрешения — «не найдено»
    await manager2.post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, count: 1 }] }).expect(404);
    await manager2.post(`/api/clients/${clientId}/access-request`).send({ comment: 'Клиент позвонил мне' }).expect(204);
    const req = (await gm().get('/api/client-access/requests')).body.find((r: { clientId: string; requestedById: string }) => r.clientId === clientId && r.requestedById === manager2User.id);
    await gm().post(`/api/client-access/requests/${req.id}/decide`).send({ decision: 'one_time' }).expect(204);
    const [p, q] = await Promise.all([
      manager2.post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, count: 1 }] }),
      manager2.post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, count: 1 }] }),
    ]);
    expect([p.status, q.status].sort()).toEqual([201, 409].sort());
    await manager2.post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, count: 1 }] }).expect(404);
    // Свой заказ на чужом клиенте менеджер видит
    const made = p.status === 201 ? p : q;
    await manager2.get(`/api/orders/${made.body.id}`).expect(200);
  });

  const CAN: Record<Role, { list: boolean; create: boolean; fact: boolean; decide: boolean; issue: boolean }> = {
    owner: { list: true, create: true, fact: false, decide: true, issue: false },
    chief_manager: { list: true, create: true, fact: false, decide: true, issue: false },
    manager: { list: true, create: true, fact: false, decide: false, issue: false },
    cashier: { list: false, create: false, fact: false, decide: false, issue: false },
    accountant: { list: false, create: false, fact: false, decide: false, issue: false },
    warehouse: { list: false, create: false, fact: false, decide: false, issue: true },
    cutter: { list: false, create: false, fact: true, decide: false, issue: false },
  };

  it.each(ROLES)('%s: права на заказы (раздел 8 ТЗ)', async (role) => {
    const g = await pricedProduct(gm());
    // Первый рулон может уйти в заказ целиком — резчик берёт второй
    const [, roll] = await inStock(g, ['900', '300']);
    const a = agents[role];
    const can = CAN[role];
    expect((await a.get('/api/orders')).status).toBe(can.list ? 200 : 403);
    expect((await a.post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, count: 1 }] })).status).toBe(can.create ? 201 : 403);
    const w = await workshop(g, 100);
    await take(roll!, [w.lineId]).expect(204);
    // Вес и количество листов вводит только резчик (Л-5)
    expect((await a.post(`/api/orders/${w.id}/lines/${w.lineId}/fact`).send({ actualKg: '14.5', actualSheets: 100 })).status).toBe(can.fact ? 200 : 403);
    expect((await a.post(`/api/orders/${w.id}/extend`).send({ days: 3 })).status).toBe(can.decide ? 400 : 403); // в цеху срока нет
    expect((await a.get('/api/orders/issue')).status).toBe(can.issue ? 200 : 403);
    // «Выдано» — только склад (Р-06, У9-5); оформить накладную — по правам на заказ
    expect((await a.post('/api/waybills/00000000-0000-4000-8000-000000000000/issue').send({ signedCopy: true })).status).toBe(can.issue ? 404 : 403);
  });

  it('много сотрудников одновременно оформляют заказы одного формата: резервы никогда не больше остатка', async () => {
    const g = await pricedProduct(gm());
    await inStock(g, ['500', '510', '520', '530']);
    const attempts = [
      place({ lines: [{ kind: 'rolls', ...g, count: 2 }] }),
      place({ lines: [sheetsLine(g, 4000)] }), // 570,4 кг
      manager2.post('/api/orders').send({ clientId: client2Id, lines: [sheetsLine(g, 3000)] }),
      gm().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, count: 1 }, sheetsLine(g, 2000)] }),
      manager2.post('/api/orders').send({ clientId: client2Id, lines: [{ kind: 'rolls', ...g, count: 2 }] }),
    ];
    const res = await Promise.all(attempts);
    expect(res.every((r) => r.status === 201 || r.status === 409)).toBe(true);
    const s = (await row(g))!;
    expect(Number(s.freeKg)).toBeGreaterThanOrEqual(0);
    expect(Number(s.availableForSheetsKg)).toBeGreaterThanOrEqual(0);
    expect(Number(s.totalKg)).toBe(2060);
    expect(Number(s.freeKg)).toBeCloseTo(2060 - Number(s.reservedUnitsKg) - Number(s.reservedWeightKg), 5);
  });
});
