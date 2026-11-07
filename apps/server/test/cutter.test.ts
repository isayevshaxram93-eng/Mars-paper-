import { ROLES, type Role } from '@mars/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addClient } from './clients-helpers';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { pricedProduct, sheetsLine } from './orders-helpers';

type G = { productId: string; formatId: string };

/**
 * Шаг 7 «Минимальные операции резчика» (У-2, №104, №116, №117; З6-2…З6-4).
 * Двенадцать обязательных проверок владельца. Все данные вымышленные.
 */
describe('резчик', () => {
  let t: TestApp;
  const agents = {} as Record<Role, Agent>;
  const users = {} as Record<Role, CreatedUser>;
  let cutter2: Agent;
  let clientId: string;
  const gm = () => agents.chief_manager;
  const mgr = () => agents.manager;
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
    const c2 = await createUser(t.pool, 'cutter');
    cutter2 = await loginAs(t.app, c2.login, PASSWORD);
    clientId = await addClient(gm(), users.manager.id);
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
  });

  async function inStock(g: G, weights: string[]) {
    const r = await gm().post('/api/stock/receipts').send({ groups: [{ ...g, units: weights.map((w) => ({ weightKg: w })) }] }).expect(201);
    const units = (await agents.warehouse.get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await agents.warehouse.post(`/api/stock/receipts/${r.body.id}/confirm`).send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) }).expect(204);
    return units.map((u) => u.id);
  }
  async function row(g: G) {
    const list = (await gm().get('/api/stock').expect(200)).body as Array<G & Record<string, string>>;
    return list.find((r) => r.productId === g.productId && r.formatId === g.formatId);
  }
  /** Заказ на листы 62×100 см, переданный в цех (1 лист ≈ 0,1426 кг). */
  async function workshop(g: G, sheets: number) {
    const o = await mgr().post('/api/orders').send({ clientId, lines: [sheetsLine(g, sheets, '62', '100')] }).expect(201);
    await mgr().post(`/api/orders/${o.body.id}/workshop`).expect(204);
    const v = (await mgr().get(`/api/orders/${o.body.id}`)).body;
    return { id: o.body.id as string, lineId: v.lines[0].id as string };
  }
  const take = (a: Agent, unitId: string, lineIds: string[]) => a.post(`/api/stock/cutter/${unitId}/take`).send({ lineIds });
  const remainder = (a: Agent, unitId: string, kg: string) => a.post(`/api/stock/cutter/${unitId}/remainder`).send({ remainderKg: kg });
  async function hold(lineId: string) {
    const { rows } = await t.pool.query(`select r.weight_kg::text as kg, r.status from order_lines l join reservations r on r.id = l.reservation_id where l.id = $1`, [lineId]);
    return rows[0] as { kg: string; status: string };
  }
  /** Остаток каждого рулона равен сумме его движений и не бывает отрицательным. */
  async function ledgerOk(g: G) {
    const { rows } = await t.pool.query(
      `select count(*)::int as n from stock_units u where u.product_id = $1 and (u.current_weight_kg < 0 or
         u.current_weight_kg <> (select coalesce(sum(delta_kg), 0) from stock_movements m where m.unit_id = u.id))`,
      [g.productId],
    );
    return rows[0].n === 0;
  }

  it('1, 7: резчик берёт рулон под заказ; после резки остаток — тот же номер, история и расход записаны', async () => {
    const g = await pricedProduct(gm());
    const [roll] = await inStock(g, ['800']);
    const o = await workshop(g, 2000); // 285,2 кг
    await take(cut(), roll!, [o.lineId]).expect(204);
    expect((await gm().get(`/api/stock/units/${roll}`)).body).toMatchObject({ state: 'cutting', currentKg: '800.0' });
    expect((await remainder(cut(), roll!, '510.3').expect(200)).body).toEqual({ usedKg: '289.7', extraKg: '4.5' });
    const u = (await gm().get(`/api/stock/units/${roll}`)).body;
    expect(u).toMatchObject({ state: 'free', currentKg: '510.3', number: expect.stringMatching(/^R-/) });
    expect(u.movements.map((m: { type: string; deltaKg: string }) => [m.type, m.deltaKg])).toEqual([
      ['cut_return', '-289.7'],
      ['cut_take', '0.0'],
      ['receipt', '800.0'],
    ]);
    const { rows } = await t.pool.query(`select before_kg::text, remainder_kg::text, used_kg::text, extra_kg::text from roll_cuts where unit_id = $1`, [roll]);
    expect(rows[0]).toEqual({ before_kg: '800.0', remainder_kg: '510.3', used_kg: '289.7', extra_kg: '4.5' });
    expect(await hold(o.lineId)).toMatchObject({ kg: '0.0' });
    expect(await ledgerOk(g)).toBe(true);
  });

  it('2: два резчика одновременно берут один рулон — рулон у одного, второй получает отказ', async () => {
    const g = await pricedProduct(gm());
    const [roll] = await inStock(g, ['700']);
    const o = await workshop(g, 500);
    const res = await Promise.all([take(cut(), roll!, [o.lineId]), take(cutter2, roll!, [o.lineId])]);
    expect(res.map((r) => r.status).sort()).toEqual([204, 409]);
    const { rows } = await t.pool.query(`select count(*)::int as n from roll_cuts where unit_id = $1`, [roll]);
    expect(rows[0].n).toBe(1);
    // Чужой рулон резчик не завершает
    const loser = res[0]!.status === 409 ? cut() : cutter2;
    await remainder(loser, roll!, '100').expect(409);
  });

  it('3, 5: один рулон для двух заказов; расход больше расчётного — сверх резерва, чужой резерв не тронут', async () => {
    const g = await pricedProduct(gm());
    const [roll, other] = await inStock(g, ['900', '400']);
    const a = await workshop(g, 1403); // 200,1 кг
    const b = await workshop(g, 701); // 100,0 кг
    const c = await workshop(g, 2000); // 285,2 кг — не режут из этого рулона
    await take(cut(), roll!, [a.lineId, b.lineId]).expect(204);
    expect((await remainder(cut(), roll!, '579.9').expect(200)).body).toEqual({ usedKg: '320.1', extraKg: '20.0' });
    expect(await hold(a.lineId)).toMatchObject({ kg: '0.0' });
    expect(await hold(b.lineId)).toMatchObject({ kg: '0.0' });
    expect(await hold(c.lineId)).toMatchObject({ kg: '285.2', status: 'active' });
    expect((await row(g))!).toMatchObject({ totalKg: '979.9', reservedWeightKg: '285.2', availableForSheetsKg: '694.7' });
    expect(other).toBeDefined();
    expect(await ledgerOk(g)).toBe(true);
  });

  it('4, 6, 8: один заказ из двух рулонов; первый израсходован полностью; расход меньше расчётного', async () => {
    const g = await pricedProduct(gm());
    const [r1, r2] = await inStock(g, ['300', '500']);
    const o = await workshop(g, 4207); // 599,9 кг
    await take(cut(), r1!, [o.lineId]).expect(204);
    expect((await remainder(cut(), r1!, '0').expect(200)).body).toEqual({ usedKg: '300.0', extraKg: '0.0' });
    expect((await gm().get(`/api/stock/units/${r1}`)).body).toMatchObject({ state: 'used_up', currentKg: '0.0' });
    expect(await hold(o.lineId)).toMatchObject({ kg: '299.9', status: 'active' }); // заказу ещё нужна бумага
    // Второй рулон: ушло меньше расчётного (290 кг вместо 299,9)
    await take(cutter2, r2!, [o.lineId]).expect(204);
    await remainder(cutter2, r2!, '210').expect(200);
    expect(await hold(o.lineId)).toMatchObject({ kg: '9.9', status: 'active' }); // остаток резерва держится до ввода веса
    expect((await row(g))!).toMatchObject({ totalKg: '210.0', availableForSheetsKg: '200.1' });
    // Резчик вводит вес и количество листов — все рулоны вернулись, резерв закрыт окончательно
    await cut().post(`/api/orders/${o.id}/lines/${o.lineId}/fact`).send({ actualKg: '604', actualSheets: 4207 }).expect(200);
    expect(await hold(o.lineId)).toMatchObject({ status: 'done' });
    expect((await row(g))!).toMatchObject({ totalKg: '210.0', reservedWeightKg: '0.0', availableForSheetsKg: '210.0' });
    expect(await ledgerOk(g)).toBe(true);
  });

  it('9: остаток больше веса рулона не принимается — ни программой, ни базой', async () => {
    const g = await pricedProduct(gm());
    const [roll] = await inStock(g, ['400']);
    const o = await workshop(g, 100);
    await take(cut(), roll!, [o.lineId]).expect(204);
    await remainder(cut(), roll!, '400.1').expect(400);
    await remainder(cut(), roll!, '-5').expect(400);
    await remainder(cut(), roll!, 'abc').expect(400);
    expect((await gm().get(`/api/stock/units/${roll}`)).body).toMatchObject({ state: 'cutting', currentKg: '400.0' });
    // В обход программы: использованный вес не сходится с весом до резки — база не примет
    await expect(t.pool.query(`update roll_cuts set remainder_kg = 500, used_kg = 0, returned_at = now() where unit_id = $1`, [roll])).rejects.toThrow(/check/);
  });

  it('10: сбой во время сохранения остатка — ничего не записано, операцию можно повторить', async () => {
    const g = await pricedProduct(gm());
    const [roll] = await inStock(g, ['600']);
    const o = await workshop(g, 1000);
    await take(cut(), roll!, [o.lineId]).expect(204);
    // Сбой внутри транзакции: база отказывает в записи доли расхода
    await t.pool.query(`alter table roll_cut_lines add constraint test_fail check (share_kg is null or share_kg < 0) not valid`);
    try {
      expect((await remainder(cut(), roll!, '450')).status).toBe(500);
    } finally {
      await t.pool.query(`alter table roll_cut_lines drop constraint test_fail`);
    }
    expect((await gm().get(`/api/stock/units/${roll}`)).body).toMatchObject({ state: 'cutting', currentKg: '600.0' });
    expect(await hold(o.lineId)).toMatchObject({ kg: '142.6', status: 'active' });
    const { rows } = await t.pool.query(`select returned_at from roll_cuts where unit_id = $1`, [roll]);
    expect(rows[0].returned_at).toBeNull();
    await remainder(cut(), roll!, '450').expect(200);
    expect((await gm().get(`/api/stock/units/${roll}`)).body.currentKg).toBe('450.0');
    expect(await ledgerOk(g)).toBe(true);
  });

  it('11: повторное нажатие «Сохранить остаток» не списывает бумагу второй раз', async () => {
    const g = await pricedProduct(gm());
    const [roll] = await inStock(g, ['700']);
    const o = await workshop(g, 1000);
    await take(cut(), roll!, [o.lineId]).expect(204);
    await take(cut(), roll!, [o.lineId]).expect(204); // повторное «Взять» — тот же рулон, вторая резка не создаётся
    const res = await Promise.all([remainder(cut(), roll!, '550'), remainder(cut(), roll!, '550'), remainder(cut(), roll!, '550')]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const { rows } = await t.pool.query(`select count(*)::int as n from stock_movements where unit_id = $1 and type = 'cut_return'`, [roll]);
    expect(rows[0].n).toBe(1);
    const { rows: cuts } = await t.pool.query(`select count(*)::int as n from roll_cuts where unit_id = $1`, [roll]);
    expect(cuts[0].n).toBe(1);
    expect((await gm().get(`/api/stock/units/${roll}`)).body.currentKg).toBe('550.0');
  });

  it('12: никто, кроме резчика этого рулона, не завершает резку; записанный расход не переписать', async () => {
    const g = await pricedProduct(gm());
    const [roll] = await inStock(g, ['500']);
    const o = await workshop(g, 500);
    await take(cut(), roll!, [o.lineId]).expect(204);
    for (const role of ROLES.filter((r) => r !== 'cutter')) {
      expect((await agents[role].post(`/api/stock/cutter/${roll}/remainder`).send({ remainderKg: '100' })).status, role).toBe(403);
      expect((await agents[role].post(`/api/stock/cutter/${roll}/take`).send({ lineIds: [o.lineId] })).status, role).toBe(403);
      expect((await agents[role].get('/api/stock/cutter')).status, role).toBe(403);
    }
    await remainder(cutter2, roll!, '100').expect(409);
    await remainder(cut(), roll!, '420').expect(200);
    // Историю резки и движения не переписать даже командой базы
    await expect(t.pool.query(`update roll_cuts set used_kg = 1 where unit_id = $1`, [roll])).rejects.toThrow(/завершена/);
    await expect(t.pool.query(`update roll_cut_lines set share_kg = 0 where line_id = $1`, [o.lineId])).rejects.toThrow(/записана/);
    await expect(t.pool.query(`delete from roll_cuts where unit_id = $1`, [roll])).rejects.toThrow(/нельзя/);
    await expect(t.pool.query(`update stock_movements set delta_kg = 0 where unit_id = $1`, [roll])).rejects.toThrow(/нельзя/);
  });

  it('резчик не берёт рулон под чужой формат, под заказ не в цеху и без заказа', async () => {
    const g = await pricedProduct(gm());
    const other = await pricedProduct(gm());
    const [roll] = await inStock(g, ['500']);
    await inStock(other, ['500']);
    const foreign = await workshop(other, 100);
    await take(cut(), roll!, [foreign.lineId]).expect(409);
    const placed = await mgr().post('/api/orders').send({ clientId, lines: [sheetsLine(g, 100, '62', '100')] }).expect(201);
    const pv = (await mgr().get(`/api/orders/${placed.body.id}`)).body;
    await take(cut(), roll!, [pv.lines[0].id]).expect(409);
    await take(cut(), roll!, []).expect(400);
    // Резчик видит только форматы с заказами в цеху и без цен
    const view = (await cut().get('/api/stock/cutter')).body;
    expect(view.groups.some((x: G) => x.productId === g.productId)).toBe(false);
    expect(JSON.stringify(view)).not.toMatch(/price|cost|sum/i);
  });

  it('несколько резчиков и менеджеров одновременно: без взаимных блокировок, остатки и резервы сходятся', async () => {
    const g = await pricedProduct(gm());
    const rolls = await inStock(g, ['700', '710', '720', '730']);
    const orders = [await workshop(g, 1000), await workshop(g, 1000), await workshop(g, 1000)];
    await take(cut(), rolls[0]!, [orders[0]!.lineId, orders[1]!.lineId]).expect(204);
    await take(cutter2, rolls[1]!, [orders[2]!.lineId]).expect(204);
    // Одновременно: оба резчика вводят остаток и вес листов, главный менеджер отменяет заказ, резчик берёт третий рулон
    const res = await Promise.all([
      remainder(cut(), rolls[0]!, '400'),
      remainder(cutter2, rolls[1]!, '560'),
      cut().post(`/api/orders/${orders[0]!.id}/lines/${orders[0]!.lineId}/fact`).send({ actualKg: '143', actualSheets: 1000 }),
      cutter2.post(`/api/orders/${orders[2]!.id}/lines/${orders[2]!.lineId}/fact`).send({ actualKg: '143.5', actualSheets: 1000 }),
      gm().post(`/api/orders/${orders[1]!.id}/cancel`).send({ reason: 'Клиент отказался' }),
      take(cut(), rolls[2]!, [orders[2]!.lineId]),
    ]);
    for (const r of res) expect(r.status, JSON.stringify(r.body)).toBeLessThan(500);
    expect(await ledgerOk(g)).toBe(true);
    const s = (await row(g))!;
    expect(Number(s.freeKg)).toBeCloseTo(Number(s.totalKg) - Number(s.reservedUnitsKg) - Number(s.reservedWeightKg), 5);
    // Заказы, у которых все рулоны вернулись и вес введён, резерв не держат
    expect(await hold(orders[0]!.lineId)).toMatchObject({ status: 'done' });
  });
});
