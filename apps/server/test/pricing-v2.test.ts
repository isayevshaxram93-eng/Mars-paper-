import { randomUUID } from 'node:crypto';
import { ROLES, payableSheetsKg, sheetsWeightRaw, sumSheets, type Role } from '@mars/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DB } from '../src/db/db.tokens';
import type { Database } from '../src/db/client';
import { REPRICE_REASON, repriceLegacyOrders } from '../src/db/reprice';
import { addClient } from './clients-helpers';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { issueByWaybill, payAll, sheetsLine } from './orders-helpers';

type G = { productId: string; formatId: string };

/**
 * Новый расчёт веса и стоимости (ВР-1…ВР-16, docs/20) — 25 обязательных проверок владельца.
 * Все данные вымышленные. Лист 62×100 см, 230 г/м² = 0,1426 кг; 3000 листов = 427,8 кг.
 * Цена без резки 15 000 сум/кг, с резкой 15 500 сум/кг.
 */
describe('новый расчёт веса и стоимости (ВР-1…ВР-16, docs/20)', () => {
  let t: TestApp;
  let db: Database;
  const agents = {} as Record<Role, Agent>;
  const users = {} as Record<Role, CreatedUser>;
  let cutter2: Agent;
  let clientId: string;
  const gm = () => agents.chief_manager;
  const mgr = () => agents.manager;
  const cut = () => agents.cutter;
  const PLAIN = 15_000;
  const CUT = 15_500;

  beforeAll(async () => {
    t = await createTestApp();
    db = t.app.get<Database>(DB);
    await clearAttempts(t.pool);
    users.owner = await ensureOwner(t.pool);
    agents.owner = await loginAs(t.app, users.owner.login, users.owner.password);
    for (const role of ROLES.filter((r) => r !== 'owner')) {
      users[role] = await createUser(t.pool, role);
      agents[role] = await loginAs(t.app, users[role].login, PASSWORD);
    }
    cutter2 = await loginAs(t.app, (await createUser(t.pool, 'cutter')).login, PASSWORD);
    clientId = await addClient(gm(), users.manager.id);
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
  });

  /** Рулонная бумага 230 г/м², ширина 62 см: две цены — без резки и с резкой (ВР-4). */
  async function product(
    plain: { basePrice: number; maxDiscount: number; minPrice: number | null } = { basePrice: PLAIN, maxDiscount: 500, minPrice: null },
    cutTerms: { basePrice: number; maxDiscount: number; minPrice: number | null } | null = { basePrice: CUT, maxDiscount: 500, minPrice: null },
  ): Promise<G> {
    const p = await gm()
      .post('/api/catalog/products')
      .send({ category: 'roll_paper', manufacturerName: `TEST-VR-${randomUUID().slice(0, 8)}`, typeName: 'FBB', densityGsm: 230 })
      .expect(201);
    const f = await gm().post(`/api/catalog/products/${p.body.id}/formats`).send({ widthCm: '62' }).expect(201);
    await gm()
      .post(`/api/catalog/products/${p.body.id}/prices`)
      .send({ formatId: null, ...plain, minQtyForDiscount: null, cut: cutTerms })
      .expect(201);
    return { productId: p.body.id as string, formatId: f.body.id as string };
  }
  async function inStock(g: G, weights: string[]) {
    const r = await gm().post('/api/stock/receipts').send({ groups: [{ ...g, units: weights.map((w) => ({ weightKg: w })) }] }).expect(201);
    const units = (await agents.warehouse.get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await agents.warehouse.post(`/api/stock/receipts/${r.body.id}/confirm`).send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) }).expect(204);
    return units.map((u) => u.id);
  }
  const order = (id: string) => gm().get(`/api/orders/${id}`).expect(200).then((r) => r.body);
  async function workshop(g: G, sheets: number, roll: string, client = clientId) {
    const o = await mgr().post('/api/orders').send({ clientId: client, lines: [sheetsLine(g, sheets, '62', '100')] }).expect(201);
    await mgr().post(`/api/orders/${o.body.id}/workshop`).expect(204);
    const lineId = (await order(o.body.id)).lines[0].id as string;
    await cut().post(`/api/stock/cutter/${roll}/take`).send({ lineIds: [lineId] }).expect(204);
    return { id: o.body.id as string, lineId };
  }
  const fact = (o: { id: string; lineId: string }, kg: string, sheets: number, who: Agent = cut()) =>
    who.post(`/api/orders/${o.id}/lines/${o.lineId}/fact`).send({ actualKg: kg, actualSheets: sheets });
  const raw = (n: number) => sheetsWeightRaw('62', '100', 230, n);

  it('1–4: 3000 листов 62×100, 230 г = 427,8 кг → к оплате 428 кг × 15 500 = 6 634 000 сум; +0,75 % нет', async () => {
    const g = await product();
    await inStock(g, ['1000']);
    const o = await mgr().post('/api/orders').send({ clientId, lines: [sheetsLine(g, 3000, '62', '100')] }).expect(201);
    const v = await order(o.body.id);
    expect(v.lines[0]).toMatchObject({ theoreticalKg: '427.800', exactKg: '427.800', billedKg: '428.000', price: CUT, priceKind: 'cut', sum: 6_634_000 });
    expect(v.total).toBe(6_634_000);
    expect(v.pricingRule).toBe('v2');
    // С +0,75 % было бы 431,009 кг и 6 680 638 сум
    expect(v.total).not.toBe(Math.round(427.8 * 1.0075 * CUT));
    expect(payableSheetsKg(raw(3000))).toBe(428n);
  });

  it('5–7: вес резчика — только контроль: 429 кг в допуске, сумма та же; 435 кг — предупреждение; граница ±2 кг', async () => {
    const g = await product();
    const rolls = await inStock(g, ['1000', '1000', '1000', '1000']);
    const a = await workshop(g, 3000, rolls[0]!);
    expect((await fact(a, '429', 3000).expect(200)).body).toMatchObject({ state: 'ok', diffKg: '1.200', percent: '0.28', billedKg: '428.000' });
    expect((await order(a.id)).lines[0]).toMatchObject({ actualKg: '429.0', billedKg: '428.000', sum: 6_634_000, deviationKg: '1.200', deviationPercent: '0.28' });
    const b = await workshop(g, 3000, rolls[1]!);
    expect((await fact(b, '435', 3000).expect(200)).body).toMatchObject({ state: 'weight_recheck', diffKg: '7.200', percent: '1.68' });
    expect((await order(b.id)).lines[0]).toMatchObject({ factState: 'weight_recheck', sum: 6_634_000 });
    // Ровно +2,0 кг к точному весу 427,8 — в допуске; +2,1 — нет; −2,0 — в допуске
    const c = await workshop(g, 3000, rolls[2]!);
    expect((await fact(c, '429.8', 3000).expect(200)).body).toMatchObject({ state: 'ok', diffKg: '2.000' });
    const d = await workshop(g, 3000, rolls[3]!);
    expect((await fact(d, '429.9', 3000).expect(200)).body).toMatchObject({ state: 'weight_recheck', diffKg: '2.100' });
    const [r5] = await inStock(g, ['1000']);
    const e = await workshop(g, 3000, r5!);
    expect((await fact(e, '425.8', 3000).expect(200)).body).toMatchObject({ state: 'ok', diffKg: '-2.000' });
  });

  it('8–10: допуск по количеству ±100 листов (параметр); 3080 и 2920 — пересчёт сам по факту', async () => {
    expect((await mgr().get('/api/settings/sheet-count-tolerance').expect(200)).body).toEqual({ value: 100 });
    const g = await product();
    const [r1, r2] = await inStock(g, ['1000', '1000']);
    const a = await workshop(g, 3000, r1!);
    expect((await fact(a, '439.2', 3080).expect(200)).body.state).toBe('ok');
    // 3080 листов = 439,208 → 439 кг × 15 500 = 6 804 500
    expect((await order(a.id)).lines[0]).toMatchObject({ billedSheets: 3080, billedKg: '439.000', exactKg: '439.208', sum: 6_804_500, factState: 'ok' });
    const b = await workshop(g, 3000, r2!);
    expect((await fact(b, '416.4', 2920).expect(200)).body.state).toBe('ok');
    // 2920 листов = 416,392 → 416 кг × 15 500 = 6 448 000
    expect((await order(b.id)).lines[0]).toMatchObject({ billedSheets: 2920, billedKg: '416.000', sum: 6_448_000 });
  });

  it('11–14: 3250 листов — согласование с клиентом; берёт все (463 кг) или 3000, остаток — на склад; партии по формуле', async () => {
    const g = await product();
    const [r1, r2] = await inStock(g, ['1000', '1000']);
    const a = await workshop(g, 3000, r1!);
    expect((await fact(a, '463.5', 3250).expect(200)).body.state).toBe('count_agree');
    expect((await order(a.id)).lines[0]).toMatchObject({ factState: 'count_agree', billedSheets: 3000, sum: 6_634_000 });
    // 12: клиент берёт все 3250 = 463,45 → 463 кг × 15 500 = 7 176 500
    await mgr().post(`/api/orders/${a.id}/lines/${a.lineId}/agree-count`).send({ accept: 'actual', note: 'Клиент берёт все 3250' }).expect(204);
    expect((await order(a.id)).lines[0]).toMatchObject({ billedSheets: 3250, billedKg: '463.000', sum: 7_176_500, factState: 'ok' });
    // 13: клиент берёт 3000 — 250 листов уходят на склад без взвешивания
    const b = await workshop(g, 3000, r2!);
    await fact(b, '463.5', 3250).expect(200);
    await mgr().post(`/api/orders/${b.id}/lines/${b.lineId}/agree-count`).send({ accept: 'ordered', note: 'Клиенту нужно 3000' }).expect(204);
    const bv = await order(b.id);
    expect(bv.lines[0]).toMatchObject({ billedSheets: 3000, billedKg: '428.000', sum: 6_634_000 });
    const batch = (await agents.warehouse.get(`/api/sheet-batches?productId=${g.productId}&w=62&l=100`).expect(200)).body.find((x: { orderNumber: string }) => x.orderNumber === bv.number);
    expect(batch).toMatchObject({ sheets: 250, exactKg: '35.650', payableKg: '36.000', weightKg: null });
    // 14: фактический вес партии — по желанию, только контроль
    await agents.cashier.post(`/api/sheet-batches/${batch.id}/weight`).send({ weightKg: '36.4' }).expect(403);
    await cut().post(`/api/sheet-batches/${batch.id}/weight`).send({ weightKg: '36.4' }).expect(204);
    const { rows: au } = await t.pool.query(`select action from audit_log where object_id = $1`, [batch.id]);
    expect(au.map((r) => r.action)).toContain('stock.sheet_batch_weighed');
    // Продажа партии — по формуле: 250 листов = 35,65 → 36 кг × 15 500 = 558 000, вес партии не влияет
    const o = await mgr().post('/api/orders').send({ clientId, lines: [{ ...sheetsLine(g, 250, '62', '100'), batchIds: [batch.id] }] }).expect(201);
    expect((await order(o.body.id)).lines[0]).toMatchObject({ billedKg: '36.000', sum: 558_000, factState: 'ok' });
  });

  it('15: смешанный заказ — одна позиция, одно округление по общему количеству; одинаковые листы двумя позициями нельзя', async () => {
    const g = await product();
    const [r1, r2] = await inStock(g, ['1000', '1000']);
    // Партия 250 листов
    const b = await workshop(g, 3000, r1!);
    await fact(b, '463.5', 3250).expect(200);
    await mgr().post(`/api/orders/${b.id}/lines/${b.lineId}/agree-count`).send({ accept: 'ordered', note: 'Клиенту нужно 3000' }).expect(204);
    const number = (await order(b.id)).number;
    const batch = (await agents.warehouse.get(`/api/sheet-batches?productId=${g.productId}&w=62&l=100`)).body.find((x: { orderNumber: string }) => x.orderNumber === number);
    // 250 со склада + 260 резкой = 510 листов = 72,726 → 73 кг × 15 500 = 1 131 500 (не 36 + 37 = 73 двумя округлениями)
    const o = await mgr().post('/api/orders').send({ clientId, lines: [{ ...sheetsLine(g, 510, '62', '100'), batchIds: [batch.id] }] }).expect(201);
    const v = await order(o.body.id);
    expect(v.lines[0]).toMatchObject({ batchSheets: 250, billedKg: '73.000', exactKg: '72.726', sum: 1_131_500 });
    expect(v.lines[0].sum).toBe(sumSheets(raw(510), CUT));
    // Те же листы (и повёрнутый формат 100×62) двумя позициями — отказ
    const dup = await mgr().post('/api/orders').send({ clientId, lines: [sheetsLine(g, 100, '62', '100'), sheetsLine(g, 200, '100', '62')] });
    expect(dup.status).toBe(400);
    expect(dup.body.code).toBe('DUPLICATE_LINE');
    void r2;
  });

  it('16–17: отдельные цены и пределы скидки без резки и с резкой (Ц4-1 по виду продажи); нет цены с резкой — листы не продаются', async () => {
    const g = await product({ basePrice: PLAIN, maxDiscount: 500, minPrice: null }, { basePrice: CUT, maxDiscount: 300, minPrice: 15_300 });
    const [roll] = await inStock(g, ['800', '1000']);
    const o = await mgr()
      .post('/api/orders')
      .send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [roll], discount: 400 }, sheetsLine(g, 1000, '62', '100', 250)] })
      .expect(201);
    const [rl, sh] = (await order(o.body.id)).lines;
    // Рулон без резки: 15 000 − 400, скидка в пределе 500
    expect(rl).toMatchObject({ priceKind: 'plain', basePrice: PLAIN, price: 14_600, needsApproval: false });
    // Листы: цена с резкой 15 500, скидка 250 ≤ 300, но 15 250 ниже минимума 15 300 — нужен запрос ГМ
    expect(sh).toMatchObject({ priceKind: 'cut', basePrice: CUT, price: 15_250, needsApproval: true });
    const o2 = await mgr().post('/api/orders').send({ clientId, lines: [sheetsLine(g, 1000, '62', '100', 400)] }).expect(201);
    expect((await order(o2.body.id)).lines[0]).toMatchObject({ needsApproval: true }); // 400 > 300
    const o3 = await mgr().post('/api/orders').send({ clientId, lines: [sheetsLine(g, 1000, '62', '100', 200)] }).expect(201);
    expect((await order(o3.body.id)).lines[0]).toMatchObject({ price: 15_300, needsApproval: false });
    // Нет цены с резкой
    const none = await product(undefined, null);
    const r = await mgr().post('/api/orders').send({ clientId, lines: [sheetsLine(none, 100, '62', '100')] });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('NO_CUT_PRICE');
  });

  it('цены с резкой задают только владелец и ГМ; история хранит обе цены; массовое изменение — отдельно по каждой цене', async () => {
    const g = await product();
    const terms = { formatId: null, basePrice: 15_100, maxDiscount: 500, minPrice: null, minQtyForDiscount: null };
    const cur = (await gm().get(`/api/catalog/${g.productId}/history`)).body[0];
    await mgr().post(`/api/catalog/products/${g.productId}/prices`).send({ ...terms, cut: { basePrice: 15_700, maxDiscount: 300, minPrice: null } }).expect(403);
    await agents.owner
      .post(`/api/catalog/products/${g.productId}/prices`)
      .send({ ...terms, expectedEntryId: cur.id, cut: { basePrice: 15_700, maxDiscount: 300, minPrice: null } })
      .expect(201);
    const h = (await gm().get(`/api/catalog/${g.productId}/history`)).body;
    expect(h[0]).toMatchObject({ basePrice: 15_100, cutPrice: 15_700, cutMaxDiscount: 300 });
    expect(h[1]).toMatchObject({ basePrice: PLAIN, cutPrice: CUT });
    // Неверная цена с резкой: скидка не меньше цены
    await gm().post(`/api/catalog/products/${g.productId}/prices`).send({ ...terms, expectedEntryId: String(h[0].id), cut: { basePrice: 500, maxDiscount: 500, minPrice: null } }).expect(400);
    // Массовое изменение цены с резкой не трогает цену без резки
    const body = { category: 'roll_paper', itemIds: [g.productId], mode: 'price', value: 15_900, target: 'cut' };
    const prev = (await gm().post('/api/catalog/mass-change/preview').send(body).expect(200)).body;
    expect(prev[0]).toMatchObject({ oldPrice: 15_700, newPrice: 15_900 });
    const expected = { [g.productId]: String(h[0].id) };
    await gm().post('/api/catalog/mass-change/apply').send({ ...body, expected }).expect(200);
    expect((await gm().get(`/api/catalog/${g.productId}/history`)).body[0]).toMatchObject({ basePrice: 15_100, cutPrice: 15_900, massChange: true });
  });

  it('18–19: рулон 800 кг без резки — 12 000 000; с резкой — 12 400 000; вес листов после резки сумму не меняет', async () => {
    const g = await product();
    const [a, b] = await inStock(g, ['800', '800']);
    const o1 = await mgr().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [a] }] }).expect(201);
    expect((await order(o1.body.id)).lines[0]).toMatchObject({ priceKind: 'plain', weightKg: '800.0', sum: 12_000_000 });
    const o2 = await mgr().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [b], sheetWidthCm: '62', sheetLengthCm: '100' }] }).expect(201);
    let v = await order(o2.body.id);
    expect(v.lines[0]).toMatchObject({ priceKind: 'cut', price: CUT, weightKg: '800.0', sum: 12_400_000 });
    await mgr().post(`/api/orders/${o2.body.id}/workshop`).expect(204);
    await cut().post(`/api/orders/${o2.body.id}/lines/${v.lines[0].id}/fact`).send({ actualKg: '794', actualSheets: 5568 }).expect(200);
    v = await order(o2.body.id);
    expect(v.lines[0]).toMatchObject({ actualKg: '794.0', sum: 12_400_000, factState: 'ok' });
    expect(v.lines[0].measurements).toHaveLength(1);
  });

  it('20: заказ из нескольких рулонов — остатки по каждому; расход и контрольная разница отдельно от веса к оплате', async () => {
    const g = await product();
    const [r1, r2] = await inStock(g, ['125', '800']);
    const o = await mgr().post('/api/orders').send({ clientId, lines: [sheetsLine(g, 1000, '62', '100')] }).expect(201); // 142,6 кг → 143 кг
    await mgr().post(`/api/orders/${o.body.id}/workshop`).expect(204);
    const lineId = (await order(o.body.id)).lines[0].id;
    await cut().post(`/api/stock/cutter/${r1}/take`).send({ lineIds: [lineId] }).expect(204);
    await cutter2.post(`/api/stock/cutter/${r2}/take`).send({ lineIds: [lineId] }).expect(204);
    await cut().post(`/api/stock/cutter/${r1}/remainder`).send({ remainderKg: '0' }).expect(200);
    await cutter2.post(`/api/stock/cutter/${r2}/remainder`).send({ remainderKg: '782' }).expect(200);
    await cutter2.post(`/api/orders/${o.body.id}/lines/${lineId}/fact`).send({ actualKg: '142.5', actualSheets: 1000 }).expect(200);
    const v = await order(o.body.id);
    expect(v.lines[0].cuts.map((c: { usedKg: string }) => c.usedKg)).toEqual(['125.0', '18.0']);
    expect(v.lines[0]).toMatchObject({ billedKg: '143.000', exactKg: '142.600', sum: 143 * CUT, consumedKg: '143.0', controlDiffKg: '0.5', actualKg: '142.5' });
    expect(v.lines[0].measurements[0].units).toHaveLength(2);
    expect((await gm().get(`/api/stock/units/${r1}`)).body).toMatchObject({ currentKg: '0.0', state: 'used_up' });
    expect((await gm().get(`/api/stock/units/${r2}`)).body.currentKg).toBe('782.0');
  });

  it('21: история измерений — первое, повторное, подтверждение менеджера; разница в кг и %; изменить запись нельзя', async () => {
    const g = await product();
    const [roll] = await inStock(g, ['1000']);
    const o = await workshop(g, 3000, roll!);
    await fact(o, '435', 3000).expect(200);
    await fact(o, '435.5', 3000).expect(200);
    await mgr().post(`/api/orders/${o.id}/lines/${o.lineId}/confirm-weight`).send({ reason: 'Бумага влажная, проверено' }).expect(204);
    const v = await order(o.id);
    expect(v.lines[0]).toMatchObject({ factState: 'ok', sum: 6_634_000 });
    const m = v.lines[0].measurements;
    expect(m.map((x: { kind: string; attempt: number }) => [x.kind, x.attempt])).toEqual([['fact', 1], ['recheck', 2], ['confirm', 3]]);
    expect(m[0]).toMatchObject({ sheets: 3000, actualKg: '435.0', theoreticalKg: '427.800', diffKg: '7.200', diffPercent: '1.68', within: false, cutter: expect.any(String), units: [expect.any(String)] });
    expect(m[1]).toMatchObject({ actualKg: '435.5', diffKg: '7.700' });
    expect(m[2]).toMatchObject({ reason: 'Бумага влажная, проверено', by: expect.any(String) });
    await expect(t.pool.query(`update sheet_measurements set actual_kg = 1 where line_id = $1`, [o.lineId])).rejects.toThrow();
    await expect(t.pool.query(`delete from sheet_measurements where line_id = $1`, [o.lineId])).rejects.toThrow();
  });

  it('22–24, ВР-16: однократный пересчёт прежних заказов; оплаченные и выданные не меняются; финансы и документы', async () => {
    const client = await addClient(gm(), users.manager.id);
    // Как Z-000001: 3000 листов по цене позиции 15 000 (цена позиции сохраняется, №94)
    const g = await product({ basePrice: 14_000, maxDiscount: 500, minPrice: null }, { basePrice: 15_000, maxDiscount: 500, minPrice: null });
    const [unitPaid, unitIssued] = await inStock(g, ['1000', '60', '1000']);
    const z = (await mgr().post('/api/orders').send({ clientId: client, lines: [sheetsLine(g, 3000, '62', '100')] }).expect(201)).body.id as string;
    const inv = (await mgr().post('/api/invoices').send({ orderIds: [z] }).expect(201)).body;
    const paid = (await mgr().post('/api/orders').send({ clientId: client, lines: [sheetsLine(g, 1000, '62', '100')] }).expect(201)).body.id as string;
    // Заказ прежнего правила: вес к оплате с +0,75 % (427,8 × 1,0075 = 431,0085 → 6 465 128 сум)
    const legacy = async (id: string, kgText: string, sum: number) => {
      await t.pool.query(`update order_lines set pricing_rule = 'v1', billed_kg = $2, sum = $3 where order_id = $1`, [id, kgText, sum]);
      await t.pool.query(`update orders set pricing_rule = 'v1', total = $2 where id = $1`, [id, sum]);
    };
    await legacy(z, '431.009', 6_465_128);
    await legacy(paid, '143.670', 2_155_050);
    // Оплата клиента зачитывается на z и paid — оплаченные заказы не пересчитываются
    // Выданный заказ рулоном прежнего правила — тоже не пересчитывается
    const issued = (await mgr().post('/api/orders').send({ clientId: client, lines: [{ kind: 'rolls', ...g, unitIds: [unitIssued] }] }).expect(201)).body.id as string;
    await payAll(agents.cashier, client);
    expect((await issueByWaybill(gm(), agents.warehouse, issued)).status).toBe(204);
    await t.pool.query(`update orders set pricing_rule = 'v1' where id = $1`, [issued]);
    const issuedBefore = await order(issued);
    void unitPaid;

    // Неоплаченный и невыданный заказ прежнего правила — у другого клиента
    const client2 = await addClient(gm(), users.manager.id);
    const z2 = (await mgr().post('/api/orders').send({ clientId: client2, lines: [sheetsLine(g, 3000, '62', '100')] }).expect(201)).body.id as string;
    const inv2 = (await mgr().post('/api/invoices').send({ orderIds: [z2] }).expect(201)).body;
    await legacy(z2, '431.009', 6_465_128);
    const invBefore = (await agents.accountant.get(`/api/invoices/${inv2.id}`).expect(200)).body;

    const first = await repriceLegacyOrders(db);
    expect(first.repriced).toBeGreaterThanOrEqual(1);
    const v = await order(z2);
    // 428 кг × 15 000 = 6 420 000 (не 15 500: цена позиции сохранена)
    expect(v).toMatchObject({ total: 6_420_000, pricingRule: 'v2', status: 'placed' });
    expect(v.lines[0]).toMatchObject({ billedKg: '428.000', price: 15_000, sum: 6_420_000 });
    const ev = v.events.find((e: { type: string }) => e.type === 'repriced');
    expect(ev.data).toMatchObject({ rule: 'v2', totalBefore: 6_465_128, total: 6_420_000, diff: -45_128, reason: REPRICE_REASON });
    const { rows: au } = await t.pool.query(`select old_values, new_values, reason from audit_log where action = 'order.repriced' and object_id = $1`, [z2]);
    expect(au).toHaveLength(1);
    expect(au[0]).toMatchObject({ old_values: { total: 6_465_128 }, new_values: { total: 6_420_000, diff: -45_128 }, reason: REPRICE_REASON });
    // Счёт получил новую версию под тем же номером (У9-4)
    const invAfter = (await agents.accountant.get(`/api/invoices/${inv2.id}`).expect(200)).body;
    expect(invAfter).toMatchObject({ number: invBefore.number, version: invBefore.version + 1 });
    expect(invAfter.content.total).toBe(6_420_000);
    expect(invAfter.content.orders[0].lines[0].weightKg).toBe('428.000');

    // Оплаченные (даже частично) и выданные — без изменений, видны главному менеджеру
    expect(await order(paid)).toMatchObject({ pricingRule: 'v1', total: 2_155_050 });
    expect(await order(z)).toMatchObject({ pricingRule: 'v1', total: 6_465_128 }); // payAll оплатил его
    const after = await order(issued);
    expect(after).toMatchObject({ pricingRule: 'v1', total: issuedBefore.total, status: issuedBefore.status });
    expect(after.events.length).toBe(issuedBefore.events.length);
    const att = (await gm().get('/api/orders/attention').expect(200)).body;
    const legacyIds = att.legacy.map((x: { orderId: string }) => x.orderId);
    expect(legacyIds).toEqual(expect.arrayContaining([paid, z, issued]));
    expect(att.legacy.find((x: { orderId: string }) => x.orderId === issued).reason).toBe('closed');
    expect((await mgr().get('/api/orders/attention')).body.legacy).toEqual([]);
    // ГМ отмечает проверку — сумма не меняется, заказ уходит из списка
    expect((await order(paid)).can.reviewPricing).toBe(true);
    await mgr().post(`/api/orders/${paid}/pricing-review`).send({ reason: 'Проверено' }).expect(403);
    await gm().post(`/api/orders/${paid}/pricing-review`).send({ reason: 'Оплата принята по прежней сумме' }).expect(204);
    await gm().post(`/api/orders/${paid}/pricing-review`).send({ reason: 'Ещё раз' }).expect(409);
    expect(await order(paid)).toMatchObject({ total: 2_155_050, pricingReviewed: { note: 'Оплата принята по прежней сумме' } });
    expect((await gm().get('/api/orders/attention')).body.legacy.map((x: { orderId: string }) => x.orderId)).not.toContain(paid);

    // Заказ без листов прежнего правила: только отметка правила, без записи о пересчёте
    const [rollUnit] = await inStock(g, ['70']);
    const ro = (await mgr().post('/api/orders').send({ clientId: client2, lines: [{ kind: 'rolls', ...g, unitIds: [rollUnit] }] }).expect(201)).body.id as string;
    await t.pool.query(`update orders set pricing_rule = 'v1' where id = $1`, [ro]);
    const roBefore = await order(ro);
    expect((await repriceLegacyOrders(db)).repriced).toBe(0);
    const roAfter = await order(ro);
    expect(roAfter).toMatchObject({ pricingRule: 'v2', total: roBefore.total, version: roBefore.version });
    expect(roAfter.events.some((e: { type: string }) => e.type === 'repriced')).toBe(false);
    // Повторный запуск ничего не меняет (идемпотентность)
    expect((await repriceLegacyOrders(db)).repriced).toBe(0);
    expect((await order(z2)).events.filter((e: { type: string }) => e.type === 'repriced')).toHaveLength(1);
    void inv;

    // 23: финансы Шага 8 — после пересчёта к оплате новая сумма
    expect((await order(z2)).money).toMatchObject({ paid: 0, left: 6_420_000 });
  });

  it('23–24: оплаченный заказ после факта 3080 — доплата; накладная и счёт с весом к оплате в целых кг', async () => {
    const client = await addClient(gm(), users.manager.id);
    const g = await product();
    const [roll] = await inStock(g, ['1000']);
    const o = await workshop(g, 3000, roll!, client);
    await payAll(agents.cashier, client);
    expect((await order(o.id)).money).toMatchObject({ paid: 6_634_000, left: 0 });
    await fact(o, '439.2', 3080).expect(200);
    expect((await order(o.id)).money).toMatchObject({ paid: 6_634_000, left: 6_804_500 - 6_634_000 });
    const inv = (await mgr().post('/api/invoices').send({ orderIds: [o.id] }).expect(201)).body;
    const iv = (await agents.cashier.get(`/api/invoices/${inv.id}`).expect(200)).body;
    expect(iv.content.orders[0].lines[0]).toMatchObject({ weightKg: '439.000', sum: 6_804_500 });
    await payAll(agents.cashier, client);
    await cut().post(`/api/stock/cutter/${roll}/remainder`).send({ remainderKg: '560' }).expect(200);
    const w = await mgr().post('/api/waybills').send({ lineIds: [o.lineId], driver: { name: 'Тестовый Водитель', phone: '901234567', plate: '01 A 123 BC' } }).expect(201);
    const wv = (await gm().get(`/api/waybills/${w.body.id}`).expect(200)).body;
    expect(wv.lines[0]).toMatchObject({ weightKg: '439.000', sheets: 3080, sum: 6_804_500 });
  });
});
