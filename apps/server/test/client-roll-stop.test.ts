import { ROLES, type Role } from '@mars/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addClient } from './clients-helpers';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { TEST_DRIVER, issueByWaybill, payAll, pricedProduct, sheetsLine } from './orders-helpers';

type G = { productId: string; formatId: string };
type O = { id: string; lineId: string };

/**
 * Целый рулон с резкой (Л-2, ВР-6) при отмене и «Закрыть по факту» (docs/27). Все данные вымышленные.
 * Лист 100×100 см, 230 г/м² — 0,23 кг; рулон шириной 100 см.
 * Факт по позиции не означает, что рулоны израсходованы: резчик подтверждает каждый рулон — «не трогал» или остаток.
 */
describe('рулон клиента с резкой: отмена и «Закрыть по факту»', () => {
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
  const product = () => pricedProduct(gm(), 'roll_paper', { basePrice: 15_000, cut: { basePrice: 15_500, maxDiscount: 500, minPrice: null } }, SIZE);
  async function inStock(g: G, weights: string[]) {
    const r = await gm().post('/api/stock/receipts').send({ groups: [{ ...g, units: weights.map((w) => ({ weightKg: w })) }] }).expect(201);
    const units = (await wh().get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await wh().post(`/api/stock/receipts/${r.body.id}/confirm`).send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) }).expect(204);
    return units.map((u) => u.id);
  }
  const order = (id: string, who: Agent = gm()) => who.get(`/api/orders/${id}`).expect(200).then((r) => r.body);
  const rollLine = (g: G, unitIds: string[]) => ({ kind: 'rolls', ...g, unitIds, sheetWidthCm: SIZE, sheetLengthCm: SIZE });
  /** Целые рулоны клиента с резкой, заказ в цеху. */
  async function rollOrder(clientId: string, g: G, unitIds: string[], extra: Array<Record<string, unknown>> = []): Promise<O & { lines: Array<{ id: string; kind: string; sheetWidthCm: string | null }> }> {
    const o = await mgr().post('/api/orders').send({ clientId, lines: [rollLine(g, unitIds), ...extra] }).expect(201);
    await mgr().post(`/api/orders/${o.body.id}/workshop`).expect(204);
    const v = await order(o.body.id);
    const line = v.lines.find((l: { kind: string; sheetWidthCm: string | null }) => l.kind === 'rolls' && l.sheetWidthCm);
    return { id: o.body.id, lineId: line.id, lines: v.lines };
  }
  const fact = (o: O, kg: string, sheets: number, reason?: string) =>
    cut().post(`/api/orders/${o.id}/lines/${o.lineId}/fact`).send({ actualKg: kg, actualSheets: sheets, ...(reason ? { reason } : {}) });
  const report = (o: O, units: Array<{ unitId: string; remainderKg: string | null }>, who: Agent = cut(), reason?: string) =>
    who.post(`/api/orders/${o.id}/lines/${o.lineId}/roll-report`).send({ units, ...(reason ? { reason } : {}) });
  const cancel = (id: string, who: Agent = gm()) => who.post(`/api/orders/${id}/cancel`).send({ reason: 'Клиент отказался' });
  const finishCancel = (id: string, who: Agent = gm()) => who.post(`/api/orders/${id}/cancel/finish`);
  const finishClose = (id: string, who: Agent = gm()) => who.post(`/api/orders/${id}/close/finish`);

  async function unit(id: string) {
    const { rows } = await t.pool.query(
      `select u.state, u.current_weight_kg::text as kg, u.reservation_id,
              (select sum(delta_kg) from stock_movements m where m.unit_id = u.id)::text as moves,
              (select array_agg(m.type order by m.id) from stock_movements m where m.unit_id = u.id) as types
         from stock_units u where u.id = $1`,
      [id],
    );
    return rows[0] as { state: string; kg: string; reservation_id: string | null; moves: string; types: string[] };
  }
  async function cutsOf(lineId: string) {
    const { rows } = await t.pool.query(
      `select c.kind, c.taken_at, c.returned_at, c.cutter_id, c.before_kg::text as before, c.remainder_kg::text as remainder, c.used_kg::text as used,
              cl.share_kg::text as share, u.id as unit_id
         from roll_cut_lines cl join roll_cuts c on c.id = cl.cut_id join stock_units u on u.id = c.unit_id where cl.line_id = $1 order by u.number`,
      [lineId],
    );
    return rows as Array<{ kind: string; taken_at: Date | null; returned_at: Date | null; cutter_id: string; before: string; remainder: string; used: string; share: string; unit_id: string }>;
  }
  async function batchesOf(lineId: string) {
    const { rows } = await t.pool.query(`select source, sheets, status from sheet_batches where line_id = $1 order by source`, [lineId]);
    return rows as Array<{ source: string; sheets: number; status: string }>;
  }
  async function resStatus(lineId: string) {
    const { rows } = await t.pool.query(`select r.status from order_lines l join reservations r on r.id = l.reservation_id where l.id = $1`, [lineId]);
    return rows[0]?.status as string;
  }
  const events = async (id: string) => ((await order(id)).events as Array<{ type: string }>).map((e) => e.type);

  // ---------- Отмена: факт ещё не сдан ----------

  it('отмена до сдачи факта, ничего не резали: ждём листы и каждый рулон; «0 и причина», «не трогал» — рулоны целые, движений нет', async () => {
    const clientId = await newClient();
    const g = await product();
    const [r1, r2] = await inStock(g, ['400', '300']);
    const o = await rollOrder(clientId, g, [r1!, r2!]);
    await cancel(o.id).expect(204);
    let v = await order(o.id);
    expect(v.status).toBe('cancelling');
    expect(v.cancelling).toMatchObject({ awaitingFact: [o.lineId], awaitingRolls: [o.lineId], openRolls: [], ready: false });
    await finishCancel(o.id).expect(400);
    // Сначала листы: без факта рулоны не подтверждаются; 0 листов — только с причиной и 0 кг
    await report(o, [{ unitId: r1!, remainderKg: null }, { unitId: r2!, remainderKg: null }]).expect(400);
    await fact(o, '0', 0).expect(400);
    await fact(o, '3.0', 0, 'Не резали').expect(400);
    // Резчик видит позицию: сдать листы и подтвердить рулоны
    const view = (await cut().get('/api/stock/cutter').expect(200)).body;
    expect(view.rollCuts.find((r: { lineId: string }) => r.lineId === o.lineId)).toMatchObject({ stop: 'cancel' });
    expect(view.rollReports.find((r: { lineId: string }) => r.lineId === o.lineId)).toMatchObject({ factDone: false, stop: 'cancel' });
    await fact(o, '0', 0, 'Рулоны клиента не резали').expect(200);
    v = await order(o.id);
    expect(v.cancelling).toMatchObject({ awaitingFact: [], awaitingRolls: [o.lineId] });
    await report(o, [{ unitId: r1!, remainderKg: null }, { unitId: r2!, remainderKg: null }]).expect(200);
    v = await order(o.id);
    expect(v.cancelling.ready).toBe(true);
    await finishCancel(o.id).expect(204);
    expect((await order(o.id)).status).toBe('cancelled');
    for (const [id, kg] of [[r1!, '400.0'], [r2!, '300.0']] as const) {
      expect(await unit(id)).toMatchObject({ state: 'free', kg, moves: kg, types: ['receipt'], reservation_id: null });
    }
    expect(await cutsOf(o.lineId)).toHaveLength(0);
    expect(await batchesOf(o.lineId)).toHaveLength(0);
    expect(await resStatus(o.lineId)).toBe('cancelled');
    const { rows } = await t.pool.query(`select reason, sheets from sheet_measurements where line_id = $1`, [o.lineId]);
    expect(rows).toEqual([{ reason: 'Рулоны клиента не резали', sheets: 0 }]);
  });

  it('частичная резка, два рулона: нарезанный — остаток свободен под тем же номером, нетронутый — целый; время начала резки не придумывается', async () => {
    const clientId = await newClient();
    const g = await product();
    const [r1, r2] = await inStock(g, ['400', '300']);
    const o = await rollOrder(clientId, g, [r1!, r2!]);
    await cancel(o.id).expect(204);
    await fact(o, '230.0', 1000).expect(200);
    // Согласованность: листы есть — значит, рулон резали; листы не тяжелее израсходованной бумаги (±2 кг)
    await report(o, [{ unitId: r1!, remainderKg: null }, { unitId: r2!, remainderKg: null }]).expect(400);
    await report(o, [{ unitId: r1!, remainderKg: '200' }, { unitId: r2!, remainderKg: null }]).expect(400); // расход 200 < 230 − 2
    await report(o, [{ unitId: r1!, remainderKg: '400' }, { unitId: r2!, remainderKg: null }]).expect(400); // остаток = весу
    await report(o, [{ unitId: r1!, remainderKg: '150' }]).expect(400); // не каждый рулон
    const ok = await report(o, [{ unitId: r1!, remainderKg: '150' }, { unitId: r2!, remainderKg: null }]).expect(200);
    expect(ok.body.usedKg).toBe('250.0');
    await report(o, [{ unitId: r1!, remainderKg: '150' }, { unitId: r2!, remainderKg: null }]).expect(409); // повтор
    expect(await unit(r1!)).toMatchObject({ state: 'free', kg: '150.0', moves: '150.0', types: ['receipt', 'cut_return'], reservation_id: null });
    expect(await unit(r2!)).toMatchObject({ state: 'free', kg: '300.0', types: ['receipt'] });
    const [c] = await cutsOf(o.lineId);
    expect(c).toMatchObject({ kind: 'client_roll', taken_at: null, cutter_id: users.cutter.id, before: '400.0', remainder: '150.0', used: '250.0', share: '250.0', unit_id: r1 });
    expect(c!.returned_at).not.toBeNull();
    const v = await order(o.id);
    expect(v.lines[0].cuts).toEqual([expect.objectContaining({ clientRoll: true, takenAt: null, usedKg: '250.0' })]);
    expect(await events(o.id)).toContain('rolls_reported');
    await finishCancel(o.id).expect(204);
    expect(await batchesOf(o.lineId)).toEqual([{ source: 'cancelled', sheets: 1000, status: 'available' }]);
    expect(await resStatus(o.lineId)).toBe('done');
    // Остаток и нетронутый рулон доступны новым заказам
    const n = await mgr().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [r1!, r2!] }] }).expect(201);
    expect((await order(n.body.id)).lines[0].weightKg).toBe('450.0');
  });

  it('нулевой остаток: рулон израсходован — его нельзя ни продать, ни зарезервировать; бумага не списывается второй раз', async () => {
    const clientId = await newClient();
    const g = await product();
    const [r1] = await inStock(g, ['240']);
    const o = await rollOrder(clientId, g, [r1!]);
    await cancel(o.id).expect(204);
    await fact(o, '230.0', 1000).expect(200);
    await report(o, [{ unitId: r1!, remainderKg: '0' }]).expect(200);
    expect(await unit(r1!)).toMatchObject({ state: 'used_up', kg: '0.0', moves: '0.0', types: ['receipt', 'cut_return'] });
    await finishCancel(o.id).expect(204);
    const again = await mgr().post('/api/orders').send({ clientId, lines: [{ kind: 'rolls', ...g, unitIds: [r1!] }] });
    expect([400, 409]).toContain(again.status);
    expect(await unit(r1!)).toMatchObject({ state: 'used_up', kg: '0.0', types: ['receipt', 'cut_return'] });
    expect(await batchesOf(o.lineId)).toEqual([{ source: 'cancelled', sheets: 1000, status: 'available' }]);
  });

  it('бумага израсходована, пригодных листов 0 (брак): расход и причина сохранены, пустая партия не создаётся', async () => {
    const clientId = await newClient();
    const g = await product();
    const [r1] = await inStock(g, ['400']);
    const o = await rollOrder(clientId, g, [r1!]);
    await cancel(o.id, own()).expect(204);
    await fact(o, '0', 0, 'Брак: рулон порван при резке, листы непригодны').expect(200);
    // Бумага израсходована, листов нет — нужна причина расхода
    const no = await report(o, [{ unitId: r1!, remainderKg: '300' }]).expect(400);
    expect(no.body.fields).toMatchObject({ reason: 'required' });
    await report(o, [{ unitId: r1!, remainderKg: '300' }], cut(), 'Брак: 100 кг ушло в отходы при порыве').expect(200);
    // ГМ до завершения видит: листы 0, причину, расход и остаток каждого рулона
    const v = await order(o.id);
    expect(v.cancelling.ready).toBe(true);
    expect(v.cancelling.reports).toEqual([
      expect.objectContaining({
        lineId: o.lineId,
        sheets: 0,
        usedKg: '100.0',
        factReason: 'Брак: рулон порван при резке, листы непригодны',
        reason: 'Брак: 100 кг ушло в отходы при порыве',
        units: [expect.objectContaining({ untouched: false, before: '400.0', remainder: '300.0', used: '100.0' })],
      }),
    ]);
    expect(v.lines[0].measurements[0]).toMatchObject({ reason: 'Брак: рулон порван при резке, листы непригодны', sheets: 0 });
    await finishCancel(o.id, own()).expect(204);
    expect(await batchesOf(o.lineId)).toHaveLength(0);
    expect(await cutsOf(o.lineId)).toEqual([expect.objectContaining({ kind: 'client_roll', used: '100.0', remainder: '300.0' })]);
    expect(await unit(r1!)).toMatchObject({ state: 'free', kg: '300.0', moves: '300.0' });
    const { rows } = await t.pool.query(`select reason from sheet_measurements where line_id = $1`, [o.lineId]);
    expect(rows[0].reason).toContain('Брак');
  });

  it('«не резали» не объясняет расход: если рулон нарезан, а листов нет — отдельная причина расхода; без расхода причина не нужна', async () => {
    const clientId = await newClient();
    const g = await product();
    const [r1, r2] = await inStock(g, ['400', '300']);
    const o = await rollOrder(clientId, g, [r1!, r2!]);
    await cancel(o.id).expect(204);
    await fact(o, '0', 0, 'Не резали').expect(200);
    const no = await report(o, [{ unitId: r1!, remainderKg: '390' }, { unitId: r2!, remainderKg: null }]).expect(400);
    expect(no.body.fields).toMatchObject({ reason: 'required' });
    // Резчик ошибся: рулоны не трогал — расхода нет, причина расхода не нужна
    await report(o, [{ unitId: r1!, remainderKg: null }, { unitId: r2!, remainderKg: null }]).expect(200);
    const v = await order(o.id);
    expect(v.cancelling.reports[0]).toMatchObject({ usedKg: '0.0', factReason: 'Не резали', reason: null });
    await finishCancel(o.id).expect(204);
    expect(await unit(r1!)).toMatchObject({ state: 'free', kg: '400.0', types: ['receipt'] });
  });

  it('факт сдан до отмены: листы повторно не вводятся, подтверждаются только рулоны; сумма заказа не меняется', async () => {
    const clientId = await newClient();
    const g = await product();
    const [r1] = await inStock(g, ['400']);
    const o = await rollOrder(clientId, g, [r1!]);
    const total = (await order(o.id)).total;
    expect(total).toBe(400 * 15_500);
    await fact(o, '230.0', 1000).expect(200);
    expect((await order(o.id)).status).toBe('ready');
    await cancel(o.id).expect(204);
    const v = await order(o.id);
    expect(v).toMatchObject({ status: 'cancelling', total });
    expect(v.cancelling).toMatchObject({ awaitingFact: [], awaitingRolls: [o.lineId] });
    await fact(o, '230.0', 1000).expect(409);
    await report(o, [{ unitId: r1!, remainderKg: '165' }]).expect(200);
    await finishCancel(o.id).expect(204);
    expect(await batchesOf(o.lineId)).toEqual([{ source: 'cancelled', sheets: 1000, status: 'available' }]);
    expect(await unit(r1!)).toMatchObject({ state: 'free', kg: '165.0', moves: '165.0' });
  });

  it('рулон не был в цеху: отмена — сразу, как раньше, рулон свободен', async () => {
    const clientId = await newClient();
    const g = await product();
    const [r1] = await inStock(g, ['400']);
    const o = await mgr().post('/api/orders').send({ clientId, lines: [rollLine(g, [r1!])] }).expect(201);
    await cancel(o.body.id, mgr()).expect(204);
    expect((await order(o.body.id)).status).toBe('cancelled');
    expect(await unit(r1!)).toMatchObject({ state: 'free', kg: '400.0', types: ['receipt'] });
  });

  // ---------- «Закрыть по факту» ----------

  it('«Закрыть по факту»: запрос менеджера → ГМ одобряет → «Закрывается»; выдача и накладная закрыты; резчик подтверждает рулоны; ГМ завершает — сумма по выданному', async () => {
    const clientId = await newClient();
    const g = await product();
    const [r1, whole] = await inStock(g, ['400', '300']);
    const o = await rollOrder(clientId, g, [r1!], [{ kind: 'rolls', ...g, unitIds: [whole] }]);
    const plainLine = o.lines.find((l) => l.kind === 'rolls' && !l.sheetWidthCm)!.id;
    // Резчик сдал листы (контроль, ВР-6) — заказ готов; клиент забрал только целый рулон
    await fact(o, '115.0', 500).expect(200);
    expect((await order(o.id)).status).toBe('ready');
    await payAll(agents.cashier, clientId);
    expect((await issueByWaybill(gm(), wh(), o.id, [plainLine])).status).toBe(204);
    expect((await order(o.id)).status).toBe('partially_issued');
    // Менеджер — запросом (заказ был в цеху, У9-26)
    expect((await mgr().post(`/api/orders/${o.id}/close`).send({ reason: 'Клиенту рулон больше не нужен' }).expect(201)).body.state).toBe('requested');
    await gm().post(`/api/orders/${o.id}/close/decide`).send({ approve: true, note: null }).expect(204);
    let v = await order(o.id);
    expect(v.status).toBe('closing');
    expect(v.closeReason).toBe('Клиенту рулон больше не нужен');
    expect(v.closing).toMatchObject({ awaitingFact: [], awaitingRolls: [o.lineId], ready: false });
    expect(v.can).toMatchObject({ issue: false, waybill: false, invoice: false, closeByFact: false, finishClose: false, cancel: false, edit: false });
    expect(await events(o.id)).toContain('close_started');
    // Выдача, накладная, повторное закрытие, повторный факт — недоступны
    expect((await gm().post('/api/waybills').send({ lineIds: [o.lineId], driver: TEST_DRIVER })).status).toBe(409);
    expect((await issueByWaybill(gm(), wh(), o.id, [o.lineId])).status).not.toBe(204);
    await gm().post(`/api/orders/${o.id}/close`).send({ reason: 'ещё раз' }).expect(400);
    await fact(o, '115.0', 500).expect(409);
    await finishClose(o.id).expect(400);
    // Сервер сам запрещает изменения, отмену, счёт, продление резерва, долг и согласование
    await mgr().put(`/api/orders/${o.id}`).send({ version: v.version, lines: [rollLine(g, [r1!])] }).expect(400);
    await gm().put(`/api/orders/${o.id}`).send({ version: v.version, lines: [rollLine(g, [r1!])] }).expect(400);
    await cancel(o.id).expect(409);
    await gm().post('/api/invoices').send({ orderIds: [o.id] }).expect(400);
    await gm().post(`/api/orders/${o.id}/extend`).send({ days: 3 }).expect(400);
    expect((await mgr().post(`/api/orders/${o.id}/credit`)).status).toBe(409);
    expect((await mgr().post(`/api/orders/${o.id}/change-request`).send({ reason: 'Изменить заказ' })).status).toBe(400);
    // Резчик получает задание: подтвердить рулоны (листы уже сданы)
    const view = (await cut().get('/api/stock/cutter').expect(200)).body;
    expect(view.rollReports.find((r: { lineId: string }) => r.lineId === o.lineId)).toMatchObject({ stop: 'close', factDone: true, actualSheets: 500 });
    await report(o, [{ unitId: r1!, remainderKg: '280' }]).expect(200);
    v = await order(o.id);
    expect(v.closing.ready).toBe(true);
    expect(v.can.finishClose).toBe(true);
    expect((await gm().get('/api/orders/attention')).body.cancelling.find((x: { orderId: string }) => x.orderId === o.id)).toMatchObject({ kind: 'close', ready: true });
    await finishClose(o.id, mgr()).expect(403);
    await finishClose(o.id, cut()).expect(403);
    await finishClose(o.id).expect(204);
    await finishClose(o.id).expect(409);
    v = await order(o.id);
    expect(v).toMatchObject({ status: 'closed', total: 300 * 15_000, closing: null });
    expect(await batchesOf(o.lineId)).toEqual([{ source: 'closed', sheets: 500, status: 'available' }]);
    // Бумага не учтена дважды: рулон — остаток 280, листы — партия 500; второй рулон выдан
    expect(await unit(r1!)).toMatchObject({ state: 'free', kg: '280.0', moves: '280.0', types: ['receipt', 'cut_return'] });
    expect(await unit(whole!)).toMatchObject({ state: 'issued' });
  });

  it('«Закрыть по факту» с «листами», рулон ещё у резчика: ГМ сразу получает «Закрывается»; после остатка — закрытие; принятые излишки не учитываются второй раз', async () => {
    const clientId = await newClient();
    const g = await product();
    const [roll, whole] = await inStock(g, ['400', '300']);
    const o = await mgr()
      .post('/api/orders')
      .send({ clientId, lines: [sheetsLine(g, 1000, SIZE, SIZE), { kind: 'rolls', ...g, unitIds: [whole] }] })
      .expect(201);
    const v0 = await order(o.body.id);
    const sheetsId = v0.lines.find((l: { kind: string }) => l.kind === 'sheets').id;
    const plainId = v0.lines.find((l: { kind: string }) => l.kind === 'rolls').id;
    const s: O = { id: o.body.id, lineId: sheetsId };
    await mgr().post(`/api/orders/${s.id}/workshop`).expect(204);
    await cut().post(`/api/stock/cutter/${roll}/take`).send({ lineIds: [sheetsId] }).expect(204);
    // Нарезано 1150 из 1000: клиент берёт заказанное, лишние 150 — партией (Л-6, Л-7); рулон ещё у резчика
    await fact(s, '264.5', 1150).expect(200);
    await mgr().post(`/api/orders/${s.id}/lines/${sheetsId}/agree-count`).send({ accept: 'ordered', note: 'Клиенту нужно 1000' }).expect(204);
    await payAll(agents.cashier, clientId);
    expect((await issueByWaybill(gm(), wh(), s.id, [plainId])).status).toBe(204);
    expect((await gm().post(`/api/orders/${s.id}/close`).send({ reason: 'Остальное клиенту не нужно' }).expect(201)).body.state).toBe('closing');
    let v = await order(s.id);
    expect(v.closing).toMatchObject({ awaitingFact: [], awaitingRolls: [] });
    expect(v.closing.openRolls).toHaveLength(1);
    // Новый рулон под закрываемый заказ взять нельзя
    const [other] = await inStock(g, ['400']);
    await cut().post(`/api/stock/cutter/${other}/take`).send({ lineIds: [sheetsId] }).expect(409);
    expect((await cut().get('/api/stock/cutter')).body.mine.flatMap((m: { lines: Array<{ lineId: string; stop: string }> }) => m.lines).find((l: { lineId: string }) => l.lineId === sheetsId)).toMatchObject({ stop: 'close', cancelling: true });
    await finishClose(s.id).expect(400);
    await cut().post(`/api/stock/cutter/${roll}/remainder`).send({ remainderKg: '135' }).expect(200);
    v = await order(s.id);
    expect(v.closing.ready).toBe(true);
    await finishClose(s.id, own()).expect(204);
    expect((await order(s.id)).status).toBe('closed');
    expect(await batchesOf(sheetsId)).toEqual([
      { source: 'closed', sheets: 1000, status: 'available' },
      { source: 'surplus', sheets: 150, status: 'available' },
    ]);
    expect(await unit(roll!)).toMatchObject({ state: 'free', kg: '135.0', moves: '135.0' });
  });

  // ---------- Обычная работа не изменилась ----------

  it('обычная выдача рулона с резкой без отмены: сумма — 100 % веса по цене с резкой, рулон списывается при выдаче один раз', async () => {
    const clientId = await newClient();
    const g = await product();
    const [r1] = await inStock(g, ['400']);
    const o = await rollOrder(clientId, g, [r1!]);
    await fact(o, '392.0', 1700).expect(200);
    const v = await order(o.id);
    expect(v).toMatchObject({ status: 'ready', total: 400 * 15_500 });
    expect(v.lines[0]).toMatchObject({ sum: 400 * 15_500, actualKg: '392.0' });
    await payAll(agents.cashier, clientId);
    expect((await issueByWaybill(gm(), wh(), o.id)).status).toBe(204);
    expect(await unit(r1!)).toMatchObject({ state: 'issued', kg: '0.0', moves: '0.0', types: ['receipt', 'issue'] });
    expect(await cutsOf(o.lineId)).toHaveLength(0);
    expect(await batchesOf(o.lineId)).toHaveLength(0);
    expect((await order(o.id)).status).toBe('closed');
  });

  // ---------- Повторы, одновременность, права ----------

  it('одновременно: два подтверждения рулонов — одно; подтверждение и завершение — одно списание и одна партия', async () => {
    const clientId = await newClient();
    const g = await product();
    const [r1] = await inStock(g, ['400']);
    const o = await rollOrder(clientId, g, [r1!]);
    await cancel(o.id).expect(204);
    await fact(o, '230.0', 1000).expect(200);
    const body = [{ unitId: r1!, remainderKg: '160' }];
    const [a, b, f] = await Promise.all([report(o, body), report(o, body), finishCancel(o.id)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([204, 400]).toContain(f.status);
    if (f.status === 400) await finishCancel(o.id).expect(204);
    await finishCancel(o.id).expect(409);
    expect(await unit(r1!)).toMatchObject({ kg: '160.0', moves: '160.0', types: ['receipt', 'cut_return'] });
    expect(await cutsOf(o.lineId)).toHaveLength(1);
    expect(await batchesOf(o.lineId)).toEqual([{ source: 'cancelled', sheets: 1000, status: 'available' }]);
  });

  it('права: подтверждает рулоны только резчик; завершают ГМ и владелец; вне отмены и закрытия подтверждение недоступно', async () => {
    const clientId = await newClient();
    const g = await product();
    const [r1] = await inStock(g, ['400']);
    const o = await rollOrder(clientId, g, [r1!]);
    await fact(o, '230.0', 1000).expect(200);
    await report(o, [{ unitId: r1!, remainderKg: '165' }]).expect(409); // заказ не отменяется и не закрывается
    await cancel(o.id).expect(204);
    for (const who of [mgr(), gm(), own(), wh(), agents.cashier]) {
      expect((await report(o, [{ unitId: r1!, remainderKg: '165' }], who)).status).toBe(403);
    }
    await report(o, [{ unitId: r1!, remainderKg: '165' }]).expect(200);
    for (const who of [mgr(), wh(), cut(), agents.cashier, agents.accountant]) {
      expect((await finishCancel(o.id, who)).status).toBe(403);
    }
    await finishCancel(o.id, own()).expect(204);
    const att = (await gm().get('/api/orders/attention').expect(200)).body;
    expect(att.cancelling.some((x: { orderId: string }) => x.orderId === o.id)).toBe(false);
  });
});
