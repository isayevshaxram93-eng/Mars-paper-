import { ROLES, type Role } from '@mars/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addClient } from './clients-helpers';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { TEST_DRIVER, issueByWaybill, payAll, pricedProduct, sheetsLine } from './orders-helpers';

type G = { productId: string; formatId: string };

/**
 * Отмена заказа после начала резки (docs/26, пункты 22–24 аудита). Все данные вымышленные.
 * Лист 100×100 см, 230 г/м² — 0,23 кг; рулон шириной 100 см.
 * Главное: нарезанное не пропадает и не учитывается дважды, бумага рулона не возвращается,
 * резервы снимаются, выдача и изменения во время отмены невозможны.
 */
describe('отмена после начала резки', () => {
  let t: TestApp;
  const agents = {} as Record<Role, Agent>;
  const users = {} as Record<Role, CreatedUser>;
  const gm = () => agents.chief_manager;
  const mgr = () => agents.manager;
  const own = () => agents.owner;
  const wh = () => agents.warehouse;
  const cut = () => agents.cutter;
  const SIZE = '100';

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
  const product = () => pricedProduct(gm(), 'roll_paper', { basePrice: 15_000 }, SIZE);
  async function inStock(g: G, weights: string[]) {
    const r = await gm().post('/api/stock/receipts').send({ groups: [{ ...g, units: weights.map((w) => ({ weightKg: w })) }] }).expect(201);
    const units = (await wh().get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await wh().post(`/api/stock/receipts/${r.body.id}/confirm`).send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) }).expect(204);
    return units.map((u) => u.id);
  }
  const order = (id: string, who: Agent = gm()) => who.get(`/api/orders/${id}`).expect(200).then((r) => r.body);
  /** Заказ на листы в цеху; batchIds — готовые партии со склада (Л-8). */
  async function workshop(clientId: string, g: G, sheets: number, batchIds?: string[]) {
    const o = await mgr().post('/api/orders').send({ clientId, lines: [{ ...sheetsLine(g, sheets, SIZE, SIZE), ...(batchIds ? { batchIds } : {}) }] }).expect(201);
    await mgr().post(`/api/orders/${o.body.id}/workshop`).expect(204);
    return { id: o.body.id as string, lineId: (await order(o.body.id)).lines[0].id as string };
  }
  const take = (unitId: string, lineIds: string[]) => cut().post(`/api/stock/cutter/${unitId}/take`).send({ lineIds });
  const fact = (o: { id: string; lineId: string }, kg: string, sheets: number, reason?: string) =>
    cut().post(`/api/orders/${o.id}/lines/${o.lineId}/fact`).send({ actualKg: kg, actualSheets: sheets, ...(reason ? { reason } : {}) });
  const remainder = (unitId: string, kg: string) => cut().post(`/api/stock/cutter/${unitId}/remainder`).send({ remainderKg: kg });
  const cancel = (id: string, who: Agent = gm(), reason = 'Клиент отказался') => who.post(`/api/orders/${id}/cancel`).send({ reason });
  const finish = (id: string, who: Agent = gm()) => who.post(`/api/orders/${id}/cancel/finish`);

  async function batchesOf(lineId: string) {
    const { rows } = await t.pool.query(
      `select b.id, b.number, b.source, b.status, b.sheets, b.order_id, b.line_id, b.cutter_id,
              (select count(*)::int from sheet_batch_moves m where m.batch_id = b.id and m.type = 'receipt') as receipts
         from sheet_batches b where b.line_id = $1 order by b.source`,
      [lineId],
    );
    return rows as Array<{ id: string; number: string; source: string; status: string; sheets: number; order_id: string; line_id: string; cutter_id: string | null; receipts: number }>;
  }
  async function hold(lineId: string) {
    const { rows } = await t.pool.query(`select r.weight_kg::text as kg, r.status from order_lines l join reservations r on r.id = l.reservation_id where l.id = $1`, [lineId]);
    return rows[0] as { kg: string; status: string };
  }
  async function unit(id: string) {
    const { rows } = await t.pool.query(
      `select u.state, u.current_weight_kg::text as kg, (select sum(delta_kg) from stock_movements m where m.unit_id = u.id)::text as moves,
              (select count(*)::int from stock_movements m where m.unit_id = u.id and m.type = 'cut_return') as returns
         from stock_units u where u.id = $1`,
      [id],
    );
    return rows[0] as { state: string; kg: string; moves: string; returns: number };
  }
  const available = async (g: G) =>
    (await wh().get(`/api/sheet-batches?productId=${g.productId}&w=${SIZE}&l=${SIZE}`).expect(200)).body as Array<{ id: string; sheets: number; orderNumber: string }>;
  const events = async (id: string) => ((await order(id)).events as Array<{ type: string; data: Record<string, unknown> }>).map((e) => e.type);

  /** Партия лишних листов (Л-7): заказ 1000, нарезано 1000 + extra, клиент берёт заказанное. */
  async function surplus(g: G, clientId: string, extra: number) {
    const [roll] = await inStock(g, ['400']);
    const o = await workshop(clientId, g, 1000);
    await take(roll!, [o.lineId]).expect(204);
    await fact(o, (0.23 * (1000 + extra)).toFixed(1), 1000 + extra).expect(200);
    await mgr().post(`/api/orders/${o.id}/lines/${o.lineId}/agree-count`).send({ accept: 'ordered', note: 'Клиенту нужно 1000' }).expect(204);
    await remainder(roll!, '100').expect(200);
    return { order: o, batch: (await batchesOf(o.lineId)).find((b) => b.source === 'surplus')! };
  }

  // ---------- До начала резки: прежний порядок ----------

  it('до начала резки: менеджер отменяет сам до цеха; в цеху без резки — ГМ и владелец, сразу «Отменён», резерв снят', async () => {
    const clientId = await newClient();
    const g = await product();
    await inStock(g, ['900']);
    const a = await mgr().post('/api/orders').send({ clientId, lines: [sheetsLine(g, 1000, SIZE, SIZE)] }).expect(201);
    const aLine = (await order(a.body.id)).lines[0].id;
    await cancel(a.body.id, mgr()).expect(204);
    expect((await order(a.body.id)).status).toBe('cancelled');
    expect(await hold(aLine)).toMatchObject({ status: 'cancelled' });
    // В цеху, рулон не брали: менеджер — только запросом (Р-09); ГМ отменяет сразу, без «Отменяется»
    const b = await workshop(clientId, g, 1000);
    await cancel(b.id, mgr()).expect(400);
    await cancel(b.id).expect(204);
    let v = await order(b.id);
    expect(v).toMatchObject({ status: 'cancelled', cancelling: null });
    expect(await hold(b.lineId)).toMatchObject({ status: 'cancelled' });
    expect(await batchesOf(b.lineId)).toHaveLength(0);
    expect(await events(b.id)).not.toContain('cancel_started');
    // Владелец — так же
    const c = await workshop(clientId, g, 500);
    await cancel(c.id, own()).expect(204);
    v = await order(c.id);
    expect(v.status).toBe('cancelled');
    // Запрос менеджера → «отменить» у ГМ до резки — тоже сразу
    const d = await workshop(clientId, g, 500);
    await mgr().post(`/api/orders/${d.id}/change-request`).send({ reason: 'Клиент передумал' }).expect(204);
    await gm().post(`/api/orders/${d.id}/change-request/decide`).send({ decision: 'cancel' }).expect(204);
    expect((await order(d.id)).status).toBe('cancelled');
  });

  // ---------- После полной резки ----------

  it('после полной резки (листы сданы, остаток введён): отмена сразу, 1000 листов — партией на склад с происхождением; партию можно продать', async () => {
    const clientId = await newClient();
    const g = await product();
    const [roll] = await inStock(g, ['400']);
    const o = await workshop(clientId, g, 1000);
    await take(roll!, [o.lineId]).expect(204);
    await fact(o, '230.0', 1000).expect(200);
    await remainder(roll!, '165').expect(200);
    expect((await order(o.id)).status).toBe('ready');
    await cancel(o.id, mgr()).expect(400); // после цеха — только ГМ (Р-09)
    await cancel(o.id).expect(204);
    const v = await order(o.id);
    expect(v.status).toBe('cancelled');
    const [b] = await batchesOf(o.lineId);
    expect(b).toMatchObject({ source: 'cancelled', status: 'available', sheets: 1000, order_id: o.id, line_id: o.lineId, cutter_id: users.cutter.id, receipts: 1 });
    expect(v.events.find((e: { type: string }) => e.type === 'cancelled').data.stocked).toEqual([b!.number]);
    // Бумага рулона не возвращается: вес = остаток, вес = сумме движений; резерв закрыт
    expect(await unit(roll!)).toMatchObject({ state: 'free', kg: '165.0', moves: '165.0', returns: 1 });
    expect((await hold(o.lineId)).status).toBe('done');
    // Партия доступна новым заказам — целиком (Л-8), продаётся и выдаётся
    expect((await available(g)).some((x) => x.id === b!.id && x.sheets === 1000)).toBe(true);
    const n = await mgr().post('/api/orders').send({ clientId, lines: [{ ...sheetsLine(g, 1000, SIZE, SIZE), batchIds: [b!.id] }] }).expect(201);
    expect((await order(n.body.id)).status).toBe('ready');
    await payAll(agents.cashier, clientId);
    expect((await issueByWaybill(gm(), wh(), n.body.id)).status).toBe(204);
    expect((await batchesOf(o.lineId))[0]).toMatchObject({ status: 'sold' });
    expect(await t.pool.query(`select type from sheet_batch_moves where batch_id = $1 order by id`, [b!.id]).then((r) => r.rows.map((x) => x.type))).toEqual(['receipt', 'reserve', 'issue']);
  });

  // ---------- Частичная резка: отмена во время резки ----------

  it('во время резки: «Отменяется», выдача и изменения закрыты; резчик сдаёт 400 л. и остаток; ГМ завершает — партия 400, резерв снят', async () => {
    const clientId = await newClient();
    const g = await product();
    const [roll, other] = await inStock(g, ['400', '400']);
    const o = await workshop(clientId, g, 1000);
    await take(roll!, [o.lineId]).expect(204);
    const totalBefore = (await order(o.id)).total;
    await cancel(o.id).expect(204);
    let v = await order(o.id);
    expect(v).toMatchObject({ status: 'cancelling', cancelReason: 'Клиент отказался', total: totalBefore });
    expect(v.cancelling).toMatchObject({ awaitingFact: [o.lineId], ready: false });
    expect(v.cancelling.openRolls).toHaveLength(1);
    expect(v.can).toMatchObject({ edit: false, cancel: false, issue: false, waybill: false, invoice: false, finishCancel: false });
    expect(await events(o.id)).toContain('cancel_started');
    // Бумага под резку держится, пока рулон у резчика
    expect(await hold(o.lineId)).toMatchObject({ status: 'active', kg: '230.0' });
    // Завершить рано нельзя; повторная отмена — конфликт
    await finish(o.id).expect(400);
    await cancel(o.id).expect(409);
    // Изменение, выдача, счёт, согласование — закрыты
    await mgr().put(`/api/orders/${o.id}`).send({ version: v.version, lines: [sheetsLine(g, 10, SIZE, SIZE)] }).expect(400);
    const wb = await gm().post('/api/waybills').send({ lineIds: [o.lineId], driver: TEST_DRIVER });
    expect(wb.status).toBe(409);
    await gm().post('/api/invoices').send({ orderIds: [o.id] }).expect(400);
    // Резчик не берёт новый рулон под отменяемый заказ и не видит его в очереди резки
    await take(other!, [o.lineId]).expect(409);
    const view = (await cut().get('/api/stock/cutter').expect(200)).body;
    expect(view.groups.flatMap((x: { orders: Array<{ lineId: string }> }) => x.orders).some((l: { lineId: string }) => l.lineId === o.lineId)).toBe(false);
    expect(view.facts.find((l: { lineId: string }) => l.lineId === o.lineId)).toMatchObject({ cancelling: true });
    expect(view.mine[0].lines[0]).toMatchObject({ lineId: o.lineId, cancelling: true });
    // Сдал 400 листов: сумма заказа не пересчитывается, согласование количества не требуется
    expect((await fact(o, '92.0', 400).expect(200)).body).toMatchObject({ state: 'ok' });
    await fact(o, '92.0', 400).expect(409); // повтор — без второго факта
    v = await order(o.id);
    expect(v).toMatchObject({ status: 'cancelling', total: totalBefore });
    expect(v.lines[0]).toMatchObject({ factState: 'ok', actualSheets: 400 });
    expect(v.cancelling).toMatchObject({ awaitingFact: [], ready: false });
    await gm().post(`/api/orders/${o.id}/lines/${o.lineId}/agree-count`).send({ accept: 'actual', note: 'Клиент принимает факт' }).expect(409);
    await finish(o.id).expect(400); // рулон ещё в резке
    await remainder(roll!, '308').expect(200);
    v = await order(o.id);
    expect(v.cancelling).toMatchObject({ ready: true, openRolls: [] });
    expect(v.can.finishCancel).toBe(true);
    expect((await order(o.id, mgr())).can.finishCancel).toBe(false);
    // Права: завершают только ГМ и владелец
    await finish(o.id, mgr()).expect(403);
    await finish(o.id, cut()).expect(403);
    await finish(o.id, wh()).expect(403);
    await finish(o.id, agents.cashier).expect(403);
    await finish(o.id).expect(204);
    await finish(o.id).expect(409); // повтор
    v = await order(o.id);
    expect(v).toMatchObject({ status: 'cancelled', cancelling: null });
    const bs = await batchesOf(o.lineId);
    expect(bs).toHaveLength(1);
    expect(bs[0]).toMatchObject({ source: 'cancelled', sheets: 400, status: 'available', receipts: 1 });
    // Рулон: 400 → 308, списано 92 кг один раз; резерв закрыт
    expect(await unit(roll!)).toMatchObject({ state: 'free', kg: '308.0', moves: '308.0', returns: 1 });
    expect(['done', 'cancelled']).toContain((await hold(o.lineId)).status);
    const { rows } = await t.pool.query(`select count(*)::int as n from reservations r join order_lines l on l.reservation_id = r.id where l.order_id = $1 and r.status = 'active'`, [o.id]);
    expect(rows[0].n).toBe(0);
    const audit = (await t.pool.query(`select action from audit_log where object_id = $1 order by at`, [o.id])).rows.map((r) => r.action);
    expect(audit).toEqual(expect.arrayContaining(['order.cancel_started', 'order.cancelled']));
  });

  it('резчик ничего не нарезал: 0 листов и 0 кг — только при отмене; остаток = весу; партия не создаётся', async () => {
    const clientId = await newClient();
    const g = await product();
    const [roll] = await inStock(g, ['400']);
    const o = await workshop(clientId, g, 1000);
    await take(roll!, [o.lineId]).expect(204);
    // В обычной работе 0 не принимается
    await fact(o, '0', 0).expect(400);
    await cancel(o.id, own()).expect(204);
    expect((await order(o.id)).status).toBe('cancelling');
    await fact(o, '5.0', 0).expect(400);
    await fact(o, '0', 5).expect(400);
    await fact(o, '0', 0, 'Рулон не резали').expect(200);
    await remainder(roll!, '400').expect(200);
    await finish(o.id, own()).expect(204);
    expect((await order(o.id)).status).toBe('cancelled');
    expect(await batchesOf(o.lineId)).toHaveLength(0);
    expect(await unit(roll!)).toMatchObject({ state: 'free', kg: '400.0', moves: '400.0' });
  });

  it('отклонение веса при отмене: повторная проверка резчиком, подтверждение менеджера — затем завершение', async () => {
    const clientId = await newClient();
    const g = await product();
    const [roll] = await inStock(g, ['400']);
    const o = await workshop(clientId, g, 1000);
    await take(roll!, [o.lineId]).expect(204);
    await remainder(roll!, '300').expect(200);
    await cancel(o.id).expect(204);
    expect((await fact(o, '110.0', 400).expect(200)).body.state).toBe('weight_recheck');
    await finish(o.id).expect(400);
    expect((await fact(o, '110.0', 400).expect(200)).body.state).toBe('weight_confirm');
    expect((await order(o.id)).cancelling.ready).toBe(false);
    await mgr().post(`/api/orders/${o.id}/lines/${o.lineId}/confirm-weight`).send({ reason: 'Взвесили повторно — верно' }).expect(204);
    expect((await order(o.id)).cancelling.ready).toBe(true);
    await finish(o.id).expect(204);
    expect((await batchesOf(o.lineId))[0]).toMatchObject({ source: 'cancelled', sheets: 400 });
  });

  // ---------- Несколько рулонов ----------

  it('несколько рулонов: остаток каждого отдельно, завершение только после последнего; расход каждого рулона — один раз', async () => {
    const clientId = await newClient();
    const g = await product();
    const [r1, r2] = await inStock(g, ['400', '400']);
    const o = await workshop(clientId, g, 3000); // 690 кг
    await take(r1!, [o.lineId]).expect(204);
    await take(r2!, [o.lineId]).expect(204);
    await cancel(o.id).expect(204);
    let v = await order(o.id);
    expect(v.cancelling.openRolls).toHaveLength(2);
    await fact(o, '345.0', 1500).expect(200);
    await remainder(r1!, '100').expect(200);
    v = await order(o.id);
    expect(v.cancelling).toMatchObject({ ready: false, awaitingFact: [] });
    expect(v.cancelling.openRolls).toHaveLength(1);
    const early = await finish(o.id).expect(400);
    expect(early.body.message).toContain(v.cancelling.openRolls[0]);
    await remainder(r2!, '155').expect(200);
    await finish(o.id).expect(204);
    expect(await batchesOf(o.lineId)).toEqual([expect.objectContaining({ source: 'cancelled', sheets: 1500, receipts: 1 })]);
    expect(await unit(r1!)).toMatchObject({ kg: '100.0', moves: '100.0', returns: 1 });
    expect(await unit(r2!)).toMatchObject({ kg: '155.0', moves: '155.0', returns: 1 });
    const { rows } = await t.pool.query(`select coalesce(sum(cl.share_kg), 0)::text as share from roll_cut_lines cl where cl.line_id = $1`, [o.lineId]);
    expect(Number(rows[0].share)).toBeLessThanOrEqual(545); // расход 300 + 245, доли — не больше расхода
  });

  // ---------- Смешанный заказ ----------

  it('смешанный заказ (150 готовых + резка 350): готовая партия сразу свободна, нарезанные 200 — новой партией; обе продаются', async () => {
    const clientId = await newClient();
    const g = await product();
    const { batch } = await surplus(g, clientId, 150);
    const [roll] = await inStock(g, ['400']);
    const o = await workshop(clientId, g, 500, [batch.id]);
    expect((await batchesOf((await order(o.id)).lines[0].id)).length).toBe(0);
    await take(roll!, [o.lineId]).expect(204);
    await cancel(o.id).expect(204);
    expect((await order(o.id)).status).toBe('cancelling');
    // Готовые листы со склада больше не держатся за заказом
    const { rows: b1 } = await t.pool.query(`select status, reserved_line_id from sheet_batches where id = $1`, [batch.id]);
    expect(b1[0]).toMatchObject({ status: 'available', reserved_line_id: null });
    const moves = (await t.pool.query(`select type from sheet_batch_moves where batch_id = $1 order by id`, [batch.id])).rows.map((r) => r.type);
    expect(moves).toEqual(['receipt', 'reserve', 'release']);
    // Резчик видит только «сдать нарезанное», без «нарезать 350»
    expect((await cut().get('/api/stock/cutter')).body.facts.find((l: { lineId: string }) => l.lineId === o.lineId)).toMatchObject({ cancelling: true, batchSheets: 150 });
    await fact(o, '46.0', 200).expect(200);
    await remainder(roll!, '354').expect(200);
    await finish(o.id).expect(204);
    const made = await batchesOf(o.lineId);
    expect(made).toEqual([expect.objectContaining({ source: 'cancelled', sheets: 200 })]);
    const list = await available(g);
    expect(list.some((x) => x.id === batch.id && x.sheets === 150)).toBe(true);
    expect(list.some((x) => x.id === made[0]!.id && x.sheets === 200)).toBe(true);
    // Обе партии — в одном новом заказе целиком
    const n = await mgr().post('/api/orders').send({ clientId, lines: [{ ...sheetsLine(g, 350, SIZE, SIZE), batchIds: [batch.id, made[0]!.id] }] }).expect(201);
    expect((await order(n.body.id)).status).toBe('ready');
  });

  // ---------- Уже учтённые излишки ----------

  it('излишки уже приняты партией (клиент взял заказанное): при отмене на склад идёт только остальное — 1000, не 1150', async () => {
    const clientId = await newClient();
    const g = await product();
    const { order: o } = await surplus(g, clientId, 150);
    expect((await order(o.id)).status).toBe('ready');
    await cancel(o.id).expect(204);
    expect((await order(o.id)).status).toBe('cancelled'); // ждать нечего — сразу
    const bs = await batchesOf(o.lineId);
    expect(bs.map((b) => [b.source, b.sheets])).toEqual([
      ['cancelled', 1000],
      ['surplus', 150],
    ]);
  });

  it('«Закрыть по факту» не учитывает принятые излишки второй раз (та же причина двойного учёта)', async () => {
    const clientId = await newClient();
    const g = await product();
    const [roll, whole] = await inStock(g, ['400', '300']);
    const o = await mgr()
      .post('/api/orders')
      .send({ clientId, lines: [sheetsLine(g, 1000, SIZE, SIZE), { kind: 'rolls', ...g, unitIds: [whole] }] })
      .expect(201);
    const v0 = await order(o.body.id);
    const sheetsLineId = v0.lines.find((l: { kind: string }) => l.kind === 'sheets').id;
    const rollLineId = v0.lines.find((l: { kind: string }) => l.kind === 'rolls').id;
    await mgr().post(`/api/orders/${o.body.id}/workshop`).expect(204);
    await take(roll!, [sheetsLineId]).expect(204);
    await fact({ id: o.body.id, lineId: sheetsLineId }, '264.5', 1150).expect(200);
    await mgr().post(`/api/orders/${o.body.id}/lines/${sheetsLineId}/agree-count`).send({ accept: 'ordered', note: 'Клиенту нужно 1000' }).expect(204);
    await remainder(roll!, '135').expect(200);
    await payAll(agents.cashier, clientId);
    expect((await issueByWaybill(gm(), wh(), o.body.id, [rollLineId])).status).toBe(204);
    expect((await order(o.body.id)).status).toBe('partially_issued');
    await gm().post(`/api/orders/${o.body.id}/close`).send({ reason: 'Клиенту листы больше не нужны' }).expect(201);
    expect((await order(o.body.id)).status).toBe('closed');
    const bs = await batchesOf(sheetsLineId);
    expect(bs.map((b) => [b.source, b.sheets])).toEqual([
      ['closed', 1000],
      ['surplus', 150],
    ]);
  });

  // ---------- Повторные и одновременные действия ----------

  it('одновременно: два руководителя начинают отмену и завершают её — одна отмена, одна партия, одно движение прихода', async () => {
    const clientId = await newClient();
    const g = await product();
    const [roll] = await inStock(g, ['400']);
    const o = await workshop(clientId, g, 1000);
    await take(roll!, [o.lineId]).expect(204);
    const starts = await Promise.all([cancel(o.id, gm()), cancel(o.id, own())]);
    expect(starts.map((r) => r.status).sort()).toEqual([204, 409]);
    expect((await events(o.id)).filter((e) => e === 'cancel_started')).toHaveLength(1);
    await fact(o, '92.0', 400).expect(200);
    // Остаток рулона и завершение одновременно: завершение либо ждёт остаток (400), либо проходит после него
    const [rem, fin1] = await Promise.all([remainder(roll!, '308'), finish(o.id)]);
    expect(rem.status).toBe(200);
    expect([204, 400]).toContain(fin1.status);
    const finals = await Promise.all([finish(o.id, gm()), finish(o.id, own())]);
    const codes = [fin1.status, ...finals.map((r) => r.status)];
    expect(codes.filter((c) => c === 204)).toHaveLength(1);
    expect((await order(o.id)).status).toBe('cancelled');
    expect(await batchesOf(o.lineId)).toEqual([expect.objectContaining({ source: 'cancelled', sheets: 400, receipts: 1 })]);
    expect((await events(o.id)).filter((e) => e === 'cancelled')).toHaveLength(1);
    expect(await unit(roll!)).toMatchObject({ kg: '308.0', moves: '308.0', returns: 1 });
  });

  it('одновременно: резчик берёт рулон и ГМ отменяет — либо отмена без резки, либо «Отменяется» с этим рулоном', async () => {
    const clientId = await newClient();
    const g = await product();
    const [roll] = await inStock(g, ['400']);
    const o = await workshop(clientId, g, 1000);
    const [tk, cn] = await Promise.all([take(roll!, [o.lineId]), cancel(o.id)]);
    expect(cn.status).toBe(204);
    const v = await order(o.id);
    if (tk.status === 204) {
      expect(v.status).toBe('cancelling');
      expect(v.cancelling.openRolls).toHaveLength(1);
      await fact(o, '0', 0, 'Рулон не резали').expect(200);
      await remainder(roll!, '400').expect(200);
      await finish(o.id).expect(204);
    } else {
      expect(tk.status).toBe(409);
      expect(v.status).toBe('cancelled');
    }
    expect((await order(o.id)).status).toBe('cancelled');
    expect(await unit(roll!)).toMatchObject({ state: 'free', kg: '400.0' });
  });

  // ---------- Права ----------

  it('права: менеджер — только запросом (ГМ решает «отменить» → «Отменяется»); склад, кассир и резчик отмену не начинают и не завершают', async () => {
    const clientId = await newClient();
    const g = await product();
    const [roll] = await inStock(g, ['400']);
    const o = await workshop(clientId, g, 1000);
    await take(roll!, [o.lineId]).expect(204);
    await cancel(o.id, mgr()).expect(400);
    for (const who of [wh(), cut(), agents.cashier, agents.accountant]) {
      expect((await cancel(o.id, who)).status).toBe(403);
    }
    await mgr().post(`/api/orders/${o.id}/change-request`).send({ reason: 'Клиент отказался' }).expect(204);
    await gm().post(`/api/orders/${o.id}/change-request/decide`).send({ decision: 'cancel' }).expect(204);
    const v = await order(o.id, mgr());
    expect(v).toMatchObject({ status: 'cancelling', changeRequest: null });
    expect(v.can.finishCancel).toBe(false);
    // ГМ видит заказ в «Моих делах»; менеджер — нет
    const att = (await gm().get('/api/orders/attention').expect(200)).body;
    expect(att.cancelling.find((x: { orderId: string }) => x.orderId === o.id)).toMatchObject({ ready: false });
    expect((await mgr().get('/api/orders/attention').expect(200)).body.cancelling).toEqual([]);
    // В списке «В работе»
    const list = (await gm().get('/api/orders?tab=active').expect(200)).body as Array<{ id: string; status: string }>;
    expect(list.find((x) => x.id === o.id)?.status).toBe('cancelling');
    await fact(o, '92.0', 400).expect(200);
    await remainder(roll!, '308').expect(200);
    expect((await gm().get('/api/orders/attention')).body.cancelling.find((x: { orderId: string }) => x.orderId === o.id)).toMatchObject({ ready: true });
    await finish(o.id, mgr()).expect(403);
    await finish(o.id, own()).expect(204);
  });
});
