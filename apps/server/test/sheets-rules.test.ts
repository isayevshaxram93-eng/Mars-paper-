import { ROLES, payableSheetsKgText, rawKgText, sheetsWeightRaw, sumSheets, type Role } from '@mars/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addClient } from './clients-helpers';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { issueByWaybill, payAll, pricedProduct, sheetsLine } from './orders-helpers';

type G = { productId: string; formatId: string };

/**
 * Правила расчёта листов, рулонов и отклонений (Л-1…Л-14, docs/17). Все данные вымышленные.
 * Рулон шириной 100 см, лист 100×100 см, 230 г/м²: 1 лист = 0,23 кг. К оплате — расчётный вес в целых кг (ВР-2, docs/20).
 */
describe('расчёт листов и отклонения (docs/17)', () => {
  let t: TestApp;
  const agents = {} as Record<Role, Agent>;
  const users = {} as Record<Role, CreatedUser>;
  let cutter2: Agent;
  let manager2: Agent;
  let clientId: string;
  const gm = () => agents.chief_manager;
  const mgr = () => agents.manager;
  const cut = () => agents.cutter;
  const PRICE = 15_000;

  beforeAll(async () => {
    t = await createTestApp();
    await clearAttempts(t.pool);
    users.owner = await ensureOwner(t.pool);
    agents.owner = await loginAs(t.app, users.owner.login, users.owner.password);
    for (const role of ROLES.filter((r) => r !== 'owner')) {
      users[role] = await createUser(t.pool, role);
      agents[role] = await loginAs(t.app, users[role].login, PASSWORD);
    }
    cutter2 = await loginAs(t.app, (await createUser(t.pool, 'cutter')).login, PASSWORD);
    manager2 = await loginAs(t.app, (await createUser(t.pool, 'manager')).login, PASSWORD);
    clientId = await addClient(gm(), users.manager.id);
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
  });

  const product = () => pricedProduct(gm(), 'roll_paper', { basePrice: PRICE }, '100');
  async function inStock(g: G, weights: string[]) {
    const r = await gm().post('/api/stock/receipts').send({ groups: [{ ...g, units: weights.map((w) => ({ weightKg: w })) }] }).expect(201);
    const units = (await agents.warehouse.get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await agents.warehouse.post(`/api/stock/receipts/${r.body.id}/confirm`).send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) }).expect(204);
    return units.map((u) => u.id);
  }
  async function workshop(g: G, sheets: number, who: Agent = mgr()) {
    const o = await who.post('/api/orders').send({ clientId, lines: [sheetsLine(g, sheets, '100', '100')] }).expect(201);
    await who.post(`/api/orders/${o.body.id}/workshop`).expect(204);
    const v = (await who.get(`/api/orders/${o.body.id}`)).body;
    return { id: o.body.id as string, lineId: v.lines[0].id as string };
  }
  const order = (id: string) => gm().get(`/api/orders/${id}`).expect(200).then((r) => r.body);
  const take = (a: Agent, unitId: string, lineIds: string[]) => a.post(`/api/stock/cutter/${unitId}/take`).send({ lineIds });
  const remainder = (a: Agent, unitId: string, kg: string) => a.post(`/api/stock/cutter/${unitId}/remainder`).send({ remainderKg: kg });
  const fact = (a: Agent, o: { id: string; lineId: string }, kg: string, sheets: number) =>
    a.post(`/api/orders/${o.id}/lines/${o.lineId}/fact`).send({ actualKg: kg, actualSheets: sheets });
  const sum = (sheets: number) => sumSheets(sheetsWeightRaw('100', '100', 230, sheets), PRICE);
  async function ledgerOk(g: G) {
    const { rows } = await t.pool.query(
      `select count(*)::int as n from stock_units u where u.product_id = $1 and (u.current_weight_kg < 0 or
         u.current_weight_kg <> (select coalesce(sum(delta_kg), 0) from stock_movements m where m.unit_id = u.id))`,
      [g.productId],
    );
    return rows[0].n === 0;
  }

  it('1–3 (ВР-2): формула, вес к оплате — целые кг без +0,75 %, целый рулон 800 кг — к оплате 800 кг', async () => {
    const g = await pricedProduct(gm(), 'roll_paper', { basePrice: PRICE });
    const [roll] = await inStock(g, ['800', '900']);
    const o = await mgr().post('/api/orders').send({ clientId, lines: [sheetsLine(g, 5000, '62', '104')] }).expect(201);
    const v = await order(o.body.id);
    expect(v.lines[0]).toMatchObject({ theoreticalKg: '741.520', billedKg: '742.000', sum: sumSheets(sheetsWeightRaw('62', '104', 230, 5000), PRICE) });
    const r = await mgr().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [roll] }] }).expect(201);
    const rv = await order(r.body.id);
    expect(rv.lines[0]).toMatchObject({ weightKg: '800.0', billedKg: null, sum: 800 * PRICE }); // не 806 кг
  });

  it('4: один рулон для трёх заказов — у каждого своё округление, расход рулона отдельно от веса к оплате', async () => {
    const g = await product();
    const [roll] = await inStock(g, ['800']);
    const a = await workshop(g, 652); // 149,96 кг
    const b = await workshop(g, 870); // 200,1 кг
    const c = await workshop(g, 652);
    await take(cut(), roll!, [a.lineId, b.lineId, c.lineId]).expect(204);
    await remainder(cut(), roll!, '295').expect(200);
    for (const [o, n] of [[a, 652], [b, 870], [c, 652]] as const) {
      const v = await order(o.id);
      expect(v.lines[0]).toMatchObject({ billedKg: payableSheetsKgText(sheetsWeightRaw('100', '100', 230, n)), sum: sum(n) });
    }
    // Факт резчика не меняет вес к оплате: сумма считается по количеству
    await fact(cut(), a, '151', 652).expect(200);
    expect((await order(a.id)).lines[0]).toMatchObject({ actualKg: '151.0', billedSheets: 652, factState: 'ok', sum: sum(652) });
    expect((await gm().get(`/api/stock/units/${roll}`)).body.currentKg).toBe('295.0');
    expect(await ledgerOk(g)).toBe(true);
  });

  it('5: один заказ из двух рулонов — остатки вводятся по каждому рулону, округление один раз', async () => {
    const g = await product();
    const [r1, r2] = await inStock(g, ['125', '800']);
    const o = await workshop(g, 652); // 149,96 кг
    await take(cut(), r1!, [o.lineId]).expect(204);
    await take(cutter2, r2!, [o.lineId]).expect(204);
    await remainder(cut(), r1!, '0').expect(200);
    await remainder(cutter2, r2!, '774').expect(200);
    const v = await order(o.id);
    expect(v.lines[0].cuts.map((c: { usedKg: string }) => c.usedKg)).toEqual(['125.0', '26.0']);
    // Факт вводит любой из резчиков этой позиции; округление — один раз
    await fact(cutter2, o, '150.5', 652).expect(200);
    expect((await order(o.id)).lines[0]).toMatchObject({ billedKg: payableSheetsKgText(sheetsWeightRaw('100', '100', 230, 652)), sum: sum(652), factState: 'ok' });
    expect(await ledgerOk(g)).toBe(true);
  });

  it('6: отклонение веса ровно 2 кг — в допуске; больше 2 кг — повторная проверка и подтверждение менеджера', async () => {
    const g = await product();
    const [r1, r2] = await inStock(g, ['1000', '1000']);
    // 4000 листов: точный теоретический вес 920,000 кг; допуск ±2 кг к нему (ВР-9)
    const ok = await workshop(g, 4000);
    await take(cut(), r1!, [ok.lineId]).expect(204);
    expect((await fact(cut(), ok, '922', 4000).expect(200)).body).toMatchObject({ state: 'ok', diffKg: '2.000' });
    const o = await workshop(g, 4000);
    await take(cut(), r2!, [o.lineId]).expect(204);
    // 922,1 кг: +2,1 кг — нужна повторная проверка резчиком
    expect((await fact(cut(), o, '922.1', 4000).expect(200)).body).toMatchObject({ state: 'weight_recheck', diffKg: '2.100' });
    let v = await order(o.id);
    expect(v.status).toBe('in_workshop');
    expect(v.lines[0].factState).toBe('weight_recheck');
    expect((await issueByWaybill(agents.chief_manager, agents.warehouse, o.id, [o.lineId])).status).toBe(409);
    // Менеджер не подтверждает до повторной проверки
    await mgr().post(`/api/orders/${o.id}/lines/${o.lineId}/confirm-weight`).send({ reason: 'Проверено' }).expect(409);
    // Повторная проверка: снова вне допуска — ждёт решения менеджера
    expect((await fact(cut(), o, '923.3', 4000).expect(200)).body).toMatchObject({ state: 'weight_confirm', diffKg: '3.300' });
    await fact(cut(), o, '923.3', 4000).expect(409); // третий ввод невозможен
    await cut().post(`/api/orders/${o.id}/lines/${o.lineId}/confirm-weight`).send({ reason: 'Сам' }).expect(403);
    await manager2.post(`/api/orders/${o.id}/lines/${o.lineId}/confirm-weight`).send({ reason: 'Чужой' }).expect(404);
    await mgr().post(`/api/orders/${o.id}/lines/${o.lineId}/confirm-weight`).send({ reason: 'Бумага влажная, клиент согласен' }).expect(204);
    v = await order(o.id);
    expect(v.status).toBe('ready');
    expect(v.lines[0]).toMatchObject({ factState: 'ok', actualKg: '923.3', billedKg: '920.000', sum: sum(4000) });
    // История: первые и исправленные данные, кто и почему
    const facts = v.events.filter((e: { type: string }) => e.type === 'fact');
    expect(facts.map((e: { data: { kg: string } }) => e.data.kg)).toEqual(['923.3', '922.1']);
    expect(facts[0].data).toMatchObject({ recheck: true, before: { kg: '922.1', sheets: 4000 } });
    expect(v.events[0]).toMatchObject({ type: 'weight_confirmed', data: { reason: 'Бумага влажная, клиент согласен' } });
  });

  it('7–8: количество ±100 — к оплате факт, пересчёт сам; больше 100 — согласование', async () => {
    const g = await product();
    const rolls = await inStock(g, ['1300', '1300', '1300', '1300']);
    const cases = [
      { made: 5100, state: 'ok' },
      { made: 4900, state: 'ok' },
      { made: 5101, state: 'count_agree' },
      { made: 4899, state: 'count_agree' },
    ];
    for (const [i, c] of cases.entries()) {
      const o = await workshop(g, 5000);
      await take(cut(), rolls[i]!, [o.lineId]).expect(204);
      const kg = rawKgText(sheetsWeightRaw('100', '100', 230, c.made)).replace(/(\.\d).*/, '$1');
      expect((await fact(cut(), o, kg, c.made).expect(200)).body.state).toBe(c.state);
      const v = await order(o.id);
      if (c.state === 'ok') expect(v.lines[0]).toMatchObject({ billedSheets: c.made, sum: sum(c.made) });
      else expect(v.lines[0]).toMatchObject({ billedSheets: 5000, sum: sum(5000), factState: 'count_agree' });
      expect(v.status).toBe(c.state === 'ok' ? 'ready' : 'in_workshop');
    }
  });

  it('9–10: согласование сверх порога; отказ от лишних — партия на складе готовых листов, одна', async () => {
    const g = await product();
    const [r1, r2] = await inStock(g, ['1400', '1400']);
    // Клиент принимает факт
    const a = await workshop(g, 5000);
    await take(cut(), r1!, [a.lineId]).expect(204);
    await fact(cut(), a, '1207.5', 5250).expect(200);
    await agents.cutter.post(`/api/orders/${a.id}/lines/${a.lineId}/agree-count`).send({ accept: 'actual', note: 'Клиент принял' }).expect(403);
    await mgr().post(`/api/orders/${a.id}/lines/${a.lineId}/agree-count`).send({ accept: 'actual', note: 'Клиент принял 5250' }).expect(204);
    expect((await order(a.id)).lines[0]).toMatchObject({ billedSheets: 5250, sum: sum(5250), factState: 'ok' });
    // Клиент берёт заказанное: 250 листов приходят на склад сами
    const b = await workshop(g, 5000);
    await take(cut(), r2!, [b.lineId]).expect(204);
    await fact(cut(), b, '1207.5', 5250).expect(200);
    const res = await Promise.all([
      mgr().post(`/api/orders/${b.id}/lines/${b.lineId}/agree-count`).send({ accept: 'ordered', note: 'Клиенту нужно 5000' }),
      mgr().post(`/api/orders/${b.id}/lines/${b.lineId}/agree-count`).send({ accept: 'ordered', note: 'Клиенту нужно 5000' }),
    ]);
    expect(res.map((r) => r.status).sort()).toEqual([204, 409]);
    const v = await order(b.id);
    expect(v.lines[0]).toMatchObject({ billedSheets: 5000, sum: sum(5000), factState: 'ok' });
    expect(v.status).toBe('ready');
    const batches = (await agents.warehouse.get('/api/sheet-batches').expect(200)).body.filter((x: { orderNumber: string }) => x.orderNumber === v.number);
    expect(batches).toEqual([expect.objectContaining({ sheets: 250, size: '100×100 см', number: expect.stringMatching(/^G-\d{6}$/) })]);
    const { rows } = await t.pool.query(`select count(*)::int as n from sheet_batch_moves m join sheet_batches b on b.id = m.batch_id where b.order_id = $1`, [b.id]);
    expect(rows[0].n).toBe(1);
    await expect(t.pool.query(`delete from sheet_batches where order_id = $1`, [b.id])).rejects.toThrow();
    // Меньше заказанного сверх порога: «взять заказанное» невозможно
    const [r3] = await inStock(g, ['1400']);
    const c = await workshop(g, 5000);
    await take(cut(), r3!, [c.lineId]).expect(204);
    await fact(cut(), c, '1104', 4800).expect(200);
    await mgr().post(`/api/orders/${c.id}/lines/${c.lineId}/agree-count`).send({ accept: 'ordered', note: 'Нет' }).expect(400);
  });

  it('порог по количеству — параметр: меняют владелец и главный менеджер, изменение в журнале', async () => {
    expect((await mgr().get('/api/settings/sheet-count-tolerance').expect(200)).body).toEqual({ value: 100 });
    await mgr().put('/api/settings/sheet-count-tolerance').send({ value: 60 }).expect(403);
    await agents.cashier.put('/api/settings/sheet-count-tolerance').send({ value: 60 }).expect(403);
    await gm().put('/api/settings/sheet-count-tolerance').send({ value: -1 }).expect(400);
    await gm().put('/api/settings/sheet-count-tolerance').send({ value: 60 }).expect(204);
    expect((await mgr().get('/api/settings/sheet-count-tolerance')).body).toEqual({ value: 60 });
    await agents.owner.put('/api/settings/sheet-count-tolerance').send({ value: 100 }).expect(204);
    const { rows } = await t.pool.query(`select old_values, new_values from audit_log where action = 'settings.changed' order by id desc limit 2`);
    expect(rows.map((r) => r.new_values.sheetCountTolerance)).toEqual([100, 60]);
  });

  it('19: факт вводит только резчик этой позиции; повторное нажатие не создаёт второй записи', async () => {
    const g = await product();
    const [roll] = await inStock(g, ['500']);
    const o = await workshop(g, 1000);
    await take(cut(), roll!, [o.lineId]).expect(204);
    await fact(cutter2, o, '231.7', 1000).expect(400); // не брал рулон для этой позиции
    const res = await Promise.all([fact(cut(), o, '231.7', 1000), fact(cut(), o, '231.7', 1000)]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    const v = await order(o.id);
    expect(v.events.filter((e: { type: string }) => e.type === 'fact')).toHaveLength(1);
    await fact(cut(), o, '231.7', 0).expect(400);
    // Резчик видит позицию в «Сдать листы», пока факт не введён
    const o2 = await workshop(g, 100);
    await take(cut(), roll!, [o.lineId]).expect(204); // повторное нажатие — без изменений
    await take(cut(), roll!, [o2.lineId]).expect(409); // другие заказы к начатой резке не добавляются
    const view = (await cut().get('/api/stock/cutter').expect(200)).body;
    expect(view.facts.some((x: { lineId: string }) => x.lineId === o.lineId)).toBe(false);
    expect(JSON.stringify(view.facts)).not.toMatch(/price|sum/i);
  });

  it('13 (Л-13, А): складское расхождение −3 и +5 кг с подтверждением ГМ; выданный заказ не пересчитывается', async () => {
    const g = await product();
    const [roll] = await inStock(g, ['400']);
    const o = await workshop(g, 1000);
    await take(cut(), roll!, [o.lineId]).expect(204);
    await remainder(cut(), roll!, '160').expect(200);
    await fact(cut(), o, '231.7', 1000).expect(200);
    await payAll(agents.cashier, clientId);
    expect((await issueByWaybill(agents.chief_manager, agents.warehouse, o.id, [o.lineId])).status).toBe(204);
    const before = await order(o.id);
    // Заказ выдан — вид Б невозможен, это складское расхождение
    await agents.warehouse.post('/api/stock/corrections').send({ unitId: roll, newKg: '157', reason: 'Перевзвесили', kind: 'production' }).expect(400);
    const c1 = await agents.warehouse.post('/api/stock/corrections').send({ unitId: roll, newKg: '157', reason: 'Перевзвесили на складе' }).expect(201);
    await mgr().post(`/api/stock/corrections/${c1.body.id}/decide`).send({ confirm: true }).expect(403);
    await gm().post(`/api/stock/corrections/${c1.body.id}/decide`).send({ confirm: true, note: 'Да' }).expect(204);
    const c2 = await agents.warehouse.post('/api/stock/corrections').send({ unitId: roll, newKg: '162', reason: 'Перевзвесили ещё раз' }).expect(201);
    await gm().post(`/api/stock/corrections/${c2.body.id}/decide`).send({ confirm: true }).expect(204);
    const done = (await gm().get('/api/stock/corrections?status=done')).body.filter((c: { unitId: string }) => c.unitId === roll);
    expect(done.map((c: { diffKg: string; kind: string; expectedKg: string; newKg: string }) => [c.kind, c.expectedKg, c.newKg, c.diffKg])).toEqual([
      ['stock', '157.0', '162.0', '+5.0'],
      ['stock', '160.0', '157.0', '−3.0'],
    ]);
    expect((await gm().get(`/api/stock/units/${roll}`)).body.currentKg).toBe('162.0');
    // Закрытый заказ: расход, сумма и история не изменились
    const after = await order(o.id);
    expect(after.lines[0].cuts).toEqual(before.lines[0].cuts);
    expect(after.total).toBe(before.total);
    expect(after.events.length).toBe(before.events.length);
    expect(await ledgerOk(g)).toBe(true);
  });

  it('13 (Л-13, Б): ошибка остатка резчика, пока заказ в работе — тот же порядок, расход заказа не перераспределяется', async () => {
    const g = await product();
    const [roll] = await inStock(g, ['400']);
    const o = await workshop(g, 1000);
    await take(cut(), roll!, [o.lineId]).expect(204);
    await remainder(cut(), roll!, '170').expect(200);
    const before = await order(o.id);
    const c = await agents.warehouse.post('/api/stock/corrections').send({ unitId: roll, newKg: '167', reason: 'Резчик ошибся в остатке', kind: 'production' }).expect(201);
    const pending = (await gm().get('/api/stock/corrections?status=awaiting')).body.find((x: { id: string }) => x.id === c.body.id);
    expect(pending).toMatchObject({ kind: 'production', diffKg: '−3.0', orders: [before.number] });
    await gm().post(`/api/stock/corrections/${c.body.id}/decide`).send({ confirm: true }).expect(204);
    expect((await gm().get(`/api/stock/units/${roll}`)).body.currentKg).toBe('167.0');
    const after = await order(o.id);
    expect(after.lines[0].cuts).toEqual(before.lines[0].cuts);
    expect(after.total).toBe(before.total);
    // После следующей операции с рулоном вид Б уже невозможен
    const o2 = await workshop(g, 100);
    await take(cut(), roll!, [o2.lineId]).expect(204);
    await remainder(cut(), roll!, '140').expect(200);
    await agents.warehouse.post('/api/stock/corrections').send({ unitId: roll, newKg: '139', reason: 'Опять', kind: 'production' }).expect(201);
    expect(await ledgerOk(g)).toBe(true);
  });
});
