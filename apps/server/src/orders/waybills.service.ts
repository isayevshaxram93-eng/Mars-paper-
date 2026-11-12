import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  missingRequisites,
  hasPermission,
  kgToTenths,
  normalizePhone,
  tenthsToKg,
  type DocsAttention,
  type Requisites,
  type ReturnKind,
  type WaybillCreated,
  type WaybillDriver,
  type WaybillRow,
  type WaybillView,
} from '@mars/shared';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { AppError, Errors } from '../common/errors';
import type { Database } from '../db/client';
import { DB, PG_POOL } from '../db/db.tokens';
import type { Tx } from '../db/db.types';
import { PdfService } from '../documents/pdf.service';
import { correctionHtml, assertRequisites, waybillHtml, type DocLang } from '../documents/templates';
import { FinanceService } from '../finance/finance.service';
import { SettingsService } from '../settings/settings.service';
import { OrdersService } from './orders.service';

const UUID = /^[0-9a-f-]{36}$/i;
const conflict = (m: string) => new AppError(HttpStatus.CONFLICT, 'CONFLICT', m);
/** Точная сумма весов: целые граммы, без ошибок округления. */
const grams = (v: string | null) => (v == null ? 0 : Math.round(Number(v) * 1000));

export interface WaybillInput {
  lineIds: string[];
  driver: { driverId: string | null; name: string; phone: string; plate: string };
  note: string | null;
  idempotencyKey: string | null;
}

/**
 * Накладные (ТЗ 1.1, раздел 3.7; R-157…R-162, R-169; У9-5…У9-7, У9-18…У9-21, У9-25).
 * Менеджер (ГМ, владелец) оформляет накладную и печатает 2 экземпляра; заведующий складом проверяет
 * товар и нажимает «Выдано» с отметкой «Подписанный экземпляр получен» — только тогда товар списывается.
 * Порядок блокировок: накладная → строки заказов (по id) → замок денег клиента.
 */
@Injectable()
export class WaybillsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
    private readonly orders: OrdersService,
    private readonly finance: FinanceService,
    private readonly settings: SettingsService,
    private readonly printer: PdfService,
  ) {}

  private async nextNumber(tx: Tx): Promise<string> {
    const { rows } = await tx.execute<{ v: number }>(sql`
      insert into document_sequences (prefix, next_value) values ('N', 2)
      on conflict (prefix) do update set next_value = document_sequences.next_value + 1
      returning next_value - 1 as v`);
    return `N-${String(rows[0]!.v).padStart(6, '0')}`;
  }

  private async event(tx: Tx, ctx: AuthContext, orderId: string, type: string, data: Record<string, unknown>) {
    await tx.execute(sql`insert into order_events (order_id, by_id, type, data) values (${orderId}, ${ctx.user.id}, ${type}, ${JSON.stringify(data)}::jsonb)`);
  }

  /** Строки заказов накладной под замком — по порядку id, чтобы не ждать друг друга по кругу. */
  private async lockOrders(tx: Tx, ids: string[]) {
    const { rows } = await tx.execute<{ id: string; number: string; client_id: string; manager_id: string; status: string; approval: string }>(sql`
      select id, number, client_id, manager_id, status, approval from orders where id in (${sql.join(
        [...new Set(ids)].sort().map((x) => sql`${x}::uuid`),
        sql`, `,
      )}) order by id for no key update`);
    return rows;
  }

  // ---------- Оформление ----------

  async create(ctx: AuthContext, input: WaybillInput, ip: string | null): Promise<WaybillCreated> {
    if (input.idempotencyKey) {
      const { rows } = await this.pool.query(`select id, number from waybills where idempotency_key = $1`, [input.idempotencyKey]);
      if (rows[0]) return { id: rows[0].id, number: rows[0].number, warnings: [] };
    }
    if (!input.lineIds.length || input.lineIds.some((x) => !UUID.test(x))) throw Errors.badRequest('Выберите позиции');
    const { rows: pre } = await this.pool.query<{ id: string; order_id: string }>(`select id, order_id from order_lines where id = any($1::uuid[])`, [input.lineIds]);
    if (pre.length !== new Set(input.lineIds).size) throw Errors.notFound();
    const orderIds = [...new Set(pre.map((l) => l.order_id))];
    try {
      return await this.db.transaction(async (tx) => {
        const orders = await this.lockOrders(tx, orderIds);
        const clientId = orders[0]!.client_id;
        if (orders.some((o) => o.client_id !== clientId)) throw Errors.badRequest('В одной накладной — заказы одного клиента (№76)');
        for (const o of orders) {
          if (!(await this.orders.ownCheck(ctx, o))) throw Errors.notFound();
          if (o.status !== 'ready' && o.status !== 'partially_issued') throw new AppError(HttpStatus.CONFLICT, 'NOT_READY', `Заказ ${o.number} не готов к выдаче`);
          if (o.approval === 'pending' || o.approval === 'rejected') throw new AppError(HttpStatus.CONFLICT, 'NOT_READY', `Цена заказа ${o.number} не одобрена`);
        }
        const { rows: lines } = await tx.execute<{ id: string; order_id: string; state: string; kind: string; fact_state: string | null; sheet_width_cm: string | null; batch_sheets: number; sum: string }>(sql`
          select id, order_id, state, kind, fact_state, sheet_width_cm, batch_sheets, sum from order_lines
           where order_id in (${sql.join(orderIds.map((x) => sql`${x}::uuid`), sql`, `)}) and state in ('open', 'issued')`);
        const pick = lines.filter((l) => input.lineIds.includes(l.id));
        if (pick.some((l) => l.state !== 'open')) throw conflict('Позиция уже выдана');
        if (pick.some((l) => (l.kind === 'sheets' || l.sheet_width_cm) && l.fact_state !== 'ok')) throw new AppError(HttpStatus.CONFLICT, 'NOT_READY', 'Резка позиции не закончена');
        // Смешанный заказ — только целиком (решение 10, У9-18).
        for (const o of orders) {
          const ol = lines.filter((l) => l.order_id === o.id);
          if (ol.some((l) => Number(l.batch_sheets) > 0) && (o.status !== 'ready' || ol.some((l) => l.state === 'open' && !input.lineIds.includes(l.id)))) {
            throw new AppError(HttpStatus.BAD_REQUEST, 'WHOLE_ONLY', `Заказ ${o.number} выдаётся только целиком`);
          }
        }
        const { rows: busy } = await tx.execute<{ number: string }>(sql`
          select w.number from waybill_lines wl join waybills w on w.id = wl.waybill_id
           where wl.active and wl.line_id in (${sql.join(input.lineIds.map((x) => sql`${x}::uuid`), sql`, `)}) limit 1`);
        if (busy[0]) throw new AppError(HttpStatus.CONFLICT, 'IN_WAYBILL', `Позиция уже в накладной ${busy[0].number}`);
        const driver = await this.driver(tx, ctx, clientId, input.driver, ip);
        const number = await this.nextNumber(tx);
        const requisites = await this.settings.company(tx);
        const { rows: w } = await tx.execute<{ id: string }>(sql`
          insert into waybills (number, client_id, driver_id, driver_name, driver_phone, driver_plate, note, requisites, created_by, idempotency_key)
          values (${number}, ${clientId}, ${driver.id}, ${driver.name}, ${driver.phone}, ${driver.plate}, ${input.note}, ${JSON.stringify(requisites)}::jsonb, ${ctx.user.id}, ${input.idempotencyKey})
          returning id`);
        const id = w[0]!.id;
        // Снимок позиций: строки заказов под замком, поэтому вид заказа — точный.
        let pos = 1;
        for (const o of orders.sort((a, b) => a.number.localeCompare(b.number))) {
          const view = await this.orders.get(ctx, o.id, { warehouse: true });
          for (const l of view.lines.filter((x) => input.lineIds.includes(x.id))) {
            const units = l.units.map((u) => ({ number: u.number, weightKg: u.weightKg }));
            await tx.execute(sql`
              insert into waybill_lines (waybill_id, line_id, order_id, position, label, format, units, weight_kg, sheets, packs, price_unit, price, sum)
              values (${id}, ${l.id}, ${o.id}, ${pos++}, ${l.label}, ${l.sheetWidthCm ? `${l.format}; ${l.sheetWidthCm}×${l.sheetLengthCm}` : l.format},
                      ${JSON.stringify(units)}::jsonb, ${l.kind === 'packs' ? null : l.weightKg}, ${l.kind === 'sheets' ? l.billedSheets : l.actualSheets},
                      ${l.kind === 'packs' ? l.units.length : null}, ${l.priceUnit}, ${l.price}, ${l.sum})`);
          }
          await this.event(tx, ctx, o.id, 'waybill_created', { waybill: number });
        }
        // Предупреждение менеджеру (Ф8-2): окончательная проверка — при «Выдано».
        const warnings: WaybillCreated['warnings'] = [];
        for (const o of orders) {
          const value = pick.filter((l) => l.order_id === o.id).reduce((s, l) => s + Number(l.sum), 0);
          const notPaid = await this.finance.issueBlock(tx, o.id, value);
          if (notPaid !== null) warnings.push({ orderNumber: o.number, notPaid });
        }
        await this.audit.write(tx, {
          actorId: ctx.user.id,
          action: 'waybill.created',
          objectType: 'waybill',
          objectId: id,
          newValues: { number, orders: orders.map((o) => o.number), lines: pick.length, driver: { name: driver.name, plate: driver.plate } },
          ip,
        });
        return { id, number, warnings };
      });
    } catch (err) {
      const e = err as { code?: string; cause?: { code?: string } };
      if ((e?.code === '23505' || e?.cause?.code === '23505') && input.idempotencyKey) {
        const { rows } = await this.pool.query(`select id, number from waybills where idempotency_key = $1`, [input.idempotencyKey]);
        if (rows[0]) return { id: rows[0].id, number: rows[0].number, warnings: [] };
      }
      if (e?.code === '23505' || e?.cause?.code === '23505') throw new AppError(HttpStatus.CONFLICT, 'IN_WAYBILL', 'Позиция уже в другой накладной');
      throw err;
    }
  }

  /** Водитель обязателен (№78, R-159): выбранный у клиента или новый — сохраняется у клиента. */
  private async driver(tx: Tx, ctx: AuthContext, clientId: string, d: WaybillInput['driver'], ip: string | null): Promise<WaybillDriver & { id: string }> {
    const phone = normalizePhone(d.phone);
    const plate = d.plate.trim().toUpperCase();
    const name = d.name.trim();
    if (!/^[0-9]{9,15}$/.test(phone)) throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Телефон водителя', { fields: { 'driver.phone': 'invalid' } });
    if (d.driverId) {
      if (!UUID.test(d.driverId)) throw Errors.notFound();
      const { rows } = await tx.execute<{ id: string; full_name: string; phone: string | null; vehicle_plate: string | null }>(sql`
        select id, full_name, phone, vehicle_plate from client_drivers where id = ${d.driverId} and client_id = ${clientId} and archived_at is null`);
      if (!rows[0]) throw Errors.notFound();
      // Недостающий телефон или госномер дописываются в карточку водителя.
      if (!rows[0].phone || !rows[0].vehicle_plate) {
        await tx.execute(sql`update client_drivers set phone = coalesce(phone, ${phone}), vehicle_plate = coalesce(vehicle_plate, ${plate}), updated_at = now() where id = ${d.driverId}`);
      }
      return { id: rows[0].id, name, phone, plate };
    }
    const { rows } = await tx.execute<{ id: string }>(sql`
      insert into client_drivers (client_id, full_name, phone, vehicle_plate) values (${clientId}, ${name}, ${phone}, ${plate}) returning id`);
    await this.audit.write(tx, { actorId: ctx.user.id, action: 'client.driver_added', objectType: 'client', objectId: clientId, newValues: { driverId: rows[0]!.id, fullName: name, phone, vehiclePlate: plate }, ip });
    return { id: rows[0]!.id, name, phone, plate };
  }

  // ---------- Склад: «Выдано» и «Вернуть менеджеру» ----------

  private async lockWaybill(tx: Tx, id: string) {
    if (!UUID.test(id)) throw Errors.notFound();
    const { rows } = await tx.execute<{ id: string; number: string; status: string; created_by: string; client_id: string }>(sql`
      select id, number, status, created_by, client_id from waybills where id = ${id} for update`);
    if (!rows[0]) throw Errors.notFound();
    return rows[0];
  }

  /**
   * «Выдано» (У9-5, У9-6, У9-18, У9-25): склад подтверждает фактическую выдачу с отметкой
   * «Подписанный экземпляр получен». Накладная выдаётся только целиком; если хотя бы один заказ не
   * проходит проверку оплаты и лимита — выдача всей накладной блокируется, менеджер видит причину.
   * Оформивший накладную её не подтверждает.
   */
  async issue(ctx: AuthContext, id: string, ip: string | null): Promise<void> {
    let blocked: Array<{ orderNumber: string; notPaid: number }> = [];
    try {
      await this.db.transaction(async (tx) => {
        const w = await this.lockWaybill(tx, id);
        if (w.status === 'issued') throw conflict('Товар по накладной уже выдан');
        if (w.status !== 'draft') throw conflict('Накладная возвращена или отменена');
        if (w.created_by === ctx.user.id) throw new AppError(HttpStatus.FORBIDDEN, 'SELF_CONFIRM', 'Свою накладную подтверждает другой сотрудник');
        const { rows: wl } = await tx.execute<{ line_id: string; order_id: string; sum: string }>(sql`
          select line_id, order_id, sum from waybill_lines where waybill_id = ${id} and active order by position`);
        const orders = await this.lockOrders(tx, wl.map((l) => l.order_id));
        for (const o of orders) {
          const value = wl.filter((l) => l.order_id === o.id).reduce((s, l) => s + Number(l.sum), 0);
          const notPaid = await this.finance.issueBlock(tx, o.id, value);
          if (notPaid !== null) blocked.push({ orderNumber: o.number, notPaid });
        }
        if (blocked.length) throw new Error('blocked');
        for (const o of orders) {
          await this.orders.issueInTx(tx, ctx, o.id, wl.filter((l) => l.order_id === o.id).map((l) => l.line_id), w.number);
        }
        await tx.execute(sql`
          update waybills set status = 'issued', issued_by = ${ctx.user.id}, issued_at = now(), signed_copy = true, blocked_at = null, blocked_info = null,
                 version = version + 1 where id = ${id}`);
        await this.audit.write(tx, { actorId: ctx.user.id, action: 'waybill.issued', objectType: 'waybill', objectId: id, newValues: { number: w.number, orders: orders.map((o) => o.number), signedCopy: true }, ip });
      });
    } catch (err) {
      if (!blocked.length) throw err;
      // Блокировка записывается отдельно: менеджер и склад видят, какой заказ и почему (У9-18).
      const info = blocked;
      blocked = [];
      await this.db.transaction(async (tx) => {
        await tx.execute(sql`update waybills set blocked_at = now(), blocked_info = ${JSON.stringify(info)}::jsonb where id = ${id} and status = 'draft'`);
        await this.audit.write(tx, { actorId: ctx.user.id, action: 'waybill.blocked', objectType: 'waybill', objectId: id, newValues: { orders: info }, ip });
      });
      throw new AppError(HttpStatus.CONFLICT, 'NOT_PAID', 'Выдача по накладной запрещена', {
        fields: { orders: info.map((b) => `${b.orderNumber} — ${b.notPaid.toLocaleString('ru-RU')}`).join('; '), notPaid: String(info.reduce((s, b) => s + b.notPaid, 0)) },
      });
    }
  }

  /** «Вернуть менеджеру» (У9-19, У9-20): склад сам накладную не меняет, причина обязательна. */
  async giveBack(ctx: AuthContext, id: string, kind: ReturnKind, note: string | null, ip: string | null): Promise<void> {
    if (kind === 'other' && !note) throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Поясните причину', { fields: { note: 'required' } });
    await this.db.transaction(async (tx) => {
      const w = await this.lockWaybill(tx, id);
      if (w.status !== 'draft') throw conflict('Накладная уже выдана, возвращена или отменена');
      await tx.execute(sql`
        update waybills set status = 'returned', returned_kind = ${kind}, returned_note = ${note}, returned_by = ${ctx.user.id}, returned_at = now(),
               version = version + 1 where id = ${id}`);
      const { rows } = await tx.execute<{ order_id: string }>(sql`select distinct order_id from waybill_lines where waybill_id = ${id}`);
      for (const r of rows) await this.event(tx, ctx, r.order_id, 'waybill_returned', { waybill: w.number, kind, note });
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'waybill.returned', objectType: 'waybill', objectId: id, newValues: { number: w.number, kind }, reason: note ?? undefined, ip });
    });
  }

  /** Может ли сотрудник распоряжаться накладной: свои заказы — менеджер, любые — ГМ и владелец (У9-21). */
  private async owns(ctx: AuthContext, id: string): Promise<boolean> {
    if (hasPermission(ctx.user, 'orders.all')) return true;
    if (!hasPermission(ctx.user, 'orders.own')) return false;
    const { rows } = await this.pool.query(
      `select distinct o.manager_id, o.client_id from waybill_lines wl join orders o on o.id = wl.order_id where wl.waybill_id = $1`,
      [id],
    );
    if (!rows.length) return false;
    for (const o of rows) if (!(await this.orders.ownCheck(ctx, o))) return false;
    return true;
  }

  /** Отмена черновика (У9-5): номер остаётся в истории со статусом «Отменена», позиции свободны. */
  async cancel(ctx: AuthContext, id: string, reason: string, ip: string | null): Promise<void> {
    if (!UUID.test(id) || !(await this.owns(ctx, id))) throw Errors.notFound();
    await this.db.transaction(async (tx) => {
      const w = await this.lockWaybill(tx, id);
      if (w.status !== 'draft' && w.status !== 'returned') throw conflict('Выданную или отменённую накладную отменить нельзя');
      await tx.execute(sql`update waybill_lines set active = false where waybill_id = ${id}`);
      await tx.execute(sql`
        update waybills set status = 'cancelled', cancel_reason = ${reason}, cancelled_by = ${ctx.user.id}, cancelled_at = now(),
               version = version + 1 where id = ${id}`);
      const { rows } = await tx.execute<{ order_id: string }>(sql`select distinct order_id from waybill_lines where waybill_id = ${id}`);
      for (const r of rows) await this.event(tx, ctx, r.order_id, 'waybill_cancelled', { waybill: w.number, reason });
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'waybill.cancelled', objectType: 'waybill', objectId: id, newValues: { number: w.number }, reason, ip });
    });
  }

  // ---------- Корректировка данных (У9-7) ----------

  async requestCorrection(ctx: AuthContext, id: string, input: { name: string; phone: string; plate: string; note: string | null; reason: string }, ip: string | null): Promise<{ id: string; number: string }> {
    if (!UUID.test(id) || !(await this.owns(ctx, id))) throw Errors.notFound();
    const phone = normalizePhone(input.phone);
    if (!/^[0-9]{9,15}$/.test(phone)) throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Телефон водителя', { fields: { phone: 'invalid' } });
    return this.db.transaction(async (tx) => {
      const w = await this.lockWaybill(tx, id);
      if (w.status !== 'issued') throw Errors.badRequest('Корректировка — только для выданной накладной');
      const { rows: pend } = await tx.execute(sql`select 1 from waybill_corrections where waybill_id = ${id} and status = 'pending'`);
      if (pend.length) throw conflict('Предыдущая корректировка ждёт решения главного менеджера');
      const before = await this.effective(tx, id);
      const next = { name: input.name.trim(), phone, plate: input.plate.trim().toUpperCase(), note: input.note };
      if (JSON.stringify(before) === JSON.stringify(next)) throw Errors.badRequest('Данные не изменились');
      const { rows: s } = await tx.execute<{ n: number }>(sql`select coalesce(max(seq), 0)::int + 1 as n from waybill_corrections where waybill_id = ${id}`);
      const seq = s[0]!.n;
      const number = `${w.number}-K${seq}`;
      const { rows } = await tx.execute<{ id: string }>(sql`
        insert into waybill_corrections (waybill_id, seq, number, old_values, new_values, reason, created_by)
        values (${id}, ${seq}, ${number}, ${JSON.stringify(before)}::jsonb, ${JSON.stringify(next)}::jsonb, ${input.reason}, ${ctx.user.id}) returning id`);
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'waybill.correction_requested', objectType: 'waybill', objectId: id, oldValues: { ...before }, newValues: { number, ...next }, reason: input.reason, ip });
      return { id: rows[0]!.id, number };
    });
  }

  async decideCorrection(ctx: AuthContext, corrId: string, approve: boolean, note: string | null, ip: string | null): Promise<void> {
    if (!UUID.test(corrId)) throw Errors.notFound();
    await this.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ waybill_id: string; number: string; status: string }>(sql`
        select waybill_id, number, status from waybill_corrections where id = ${corrId} for update`);
      if (!rows[0]) throw Errors.notFound();
      if (rows[0].status !== 'pending') throw conflict('Корректировка уже рассмотрена');
      await tx.execute(sql`
        update waybill_corrections set status = ${approve ? 'approved' : 'rejected'}, decided_by = ${ctx.user.id}, decided_at = now(), decision_note = ${note}
         where id = ${corrId}`);
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'waybill.correction_decided', objectType: 'waybill', objectId: rows[0].waybill_id, newValues: { number: rows[0].number, approve }, reason: note ?? undefined, ip });
    });
  }

  /** Действующие данные водителя: исходные или последней подтверждённой корректировки. */
  private async effective(tx: Tx, id: string): Promise<WaybillDriver & { note: string | null }> {
    const { rows } = await tx.execute<{ new_values: WaybillDriver & { note: string | null } }>(sql`
      select new_values from waybill_corrections where waybill_id = ${id} and status = 'approved' order by seq desc limit 1`);
    if (rows[0]) return rows[0].new_values;
    const { rows: w } = await tx.execute<{ driver_name: string; driver_phone: string; driver_plate: string; note: string | null }>(sql`
      select driver_name, driver_phone, driver_plate, note from waybills where id = ${id}`);
    return { name: w[0]!.driver_name, phone: w[0]!.driver_phone, plate: w[0]!.driver_plate, note: w[0]!.note };
  }

  // ---------- Чтение ----------

  /** Кто видит накладную: оформившие (свои заказы), руководство, склад, касса и бухгалтерия (R-162). */
  private async canSee(ctx: AuthContext, id: string): Promise<boolean> {
    const u = ctx.user;
    if (['orders.all', 'issue.goods', 'payments.control', 'invoices.view'].some((p) => hasPermission(u, p as never))) return true;
    return this.owns(ctx, id);
  }

  async get(ctx: AuthContext, id: string): Promise<WaybillView> {
    if (!UUID.test(id) || !(await this.canSee(ctx, id))) throw Errors.notFound();
    const { rows } = await this.pool.query(
      `select w.*, c.name as client, cb.full_name as created_name, ib.full_name as issued_name, rb.full_name as returned_name, xb.full_name as cancelled_name
         from waybills w join clients c on c.id = w.client_id left join users cb on cb.id = w.created_by left join users ib on ib.id = w.issued_by
         left join users rb on rb.id = w.returned_by left join users xb on xb.id = w.cancelled_by where w.id = $1`,
      [id],
    );
    const w = rows[0];
    if (!w) throw Errors.notFound();
    const { rows: lines } = await this.pool.query(
      `select wl.*, o.number as order_number from waybill_lines wl join orders o on o.id = wl.order_id where wl.waybill_id = $1 order by wl.position`,
      [id],
    );
    const { rows: ords } = await this.pool.query(
      `select distinct o.id, o.number, m.full_name as manager from waybill_lines wl join orders o on o.id = wl.order_id left join users m on m.id = o.manager_id
        where wl.waybill_id = $1 order by o.number`,
      [id],
    );
    const { rows: corr } = await this.pool.query(
      `select k.*, cb.full_name as created_name, db.full_name as decided_name from waybill_corrections k left join users cb on cb.id = k.created_by
         left join users db on db.id = k.decided_by where k.waybill_id = $1 order by k.seq`,
      [id],
    );
    const approved = corr.filter((k) => k.status === 'approved').at(-1);
    const original = { name: w.driver_name, phone: w.driver_phone, plate: w.driver_plate };
    const driver = approved ? { name: approved.new_values.name, phone: approved.new_values.phone, plate: approved.new_values.plate } : original;
    const owns = await this.owns(ctx, id);
    const status = w.status as WaybillView['status'];
    return {
      id: w.id,
      missingRequisites: missingRequisites(w.requisites as Requisites),
      number: w.number,
      status,
      clientId: w.client_id,
      clientName: w.client,
      driver,
      originalDriver: original,
      note: approved ? approved.new_values.note : w.note,
      createdAt: w.created_at.toISOString(),
      createdBy: w.created_name,
      createdById: w.created_by,
      issuedAt: w.issued_at?.toISOString() ?? null,
      issuedBy: w.issued_name,
      signedCopy: w.signed_copy,
      returnedKind: w.returned_kind,
      returnedNote: w.returned_note,
      returnedBy: w.returned_name,
      returnedAt: w.returned_at?.toISOString() ?? null,
      cancelReason: w.cancel_reason,
      cancelledBy: w.cancelled_name,
      cancelledAt: w.cancelled_at?.toISOString() ?? null,
      blocked: w.blocked_at && status === 'draft' ? { at: w.blocked_at.toISOString(), orders: w.blocked_info ?? [] } : null,
      orders: ords.map((o) => ({ id: o.id, number: o.number, managerName: o.manager })),
      lines: lines.map((l) => ({
        lineId: l.line_id,
        orderId: l.order_id,
        orderNumber: l.order_number,
        position: l.position,
        label: l.label,
        format: l.format,
        units: l.units,
        weightKg: l.weight_kg,
        sheets: l.sheets,
        packs: l.packs,
        priceUnit: l.price_unit,
        price: Number(l.price),
        sum: Number(l.sum),
      })),
      total: lines.reduce((s, l) => s + Number(l.sum), 0),
      totalKg: (lines.reduce((s, l) => s + grams(l.weight_kg), 0) / 1000).toFixed(3),
      corrections: corr.map((k) => ({
        id: k.id,
        number: k.number,
        status: k.status,
        oldValues: k.old_values,
        newValues: k.new_values,
        reason: k.reason,
        createdBy: k.created_name,
        createdAt: k.created_at.toISOString(),
        decidedBy: k.decided_name,
        decidedAt: k.decided_at?.toISOString() ?? null,
        decisionNote: k.decision_note,
      })),
      can: {
        issue: hasPermission(ctx.user, 'issue.goods') && status === 'draft' && w.created_by !== ctx.user.id,
        giveBack: hasPermission(ctx.user, 'issue.goods') && status === 'draft',
        cancel: owns && (status === 'draft' || status === 'returned'),
        correct: owns && status === 'issued' && !corr.some((k) => k.status === 'pending'),
        decideCorrection: hasPermission(ctx.user, 'approvals.decide') && corr.some((k) => k.status === 'pending'),
      },
    };
  }

  async list(ctx: AuthContext, q: { status: 'open' | 'issued' | 'all'; clientId?: string; orderId?: string }): Promise<WaybillRow[]> {
    const args: unknown[] = [];
    const where: string[] = [];
    if (q.status === 'open') where.push(`w.status in ('draft', 'returned')`);
    if (q.status === 'issued') where.push(`w.status = 'issued'`);
    if (q.clientId && UUID.test(q.clientId)) {
      args.push(q.clientId);
      where.push(`w.client_id = $${args.length}`);
    }
    if (q.orderId && UUID.test(q.orderId)) {
      args.push(q.orderId);
      where.push(`exists (select 1 from waybill_lines x where x.waybill_id = w.id and x.order_id = $${args.length})`);
    }
    const seesAll = ['orders.all', 'issue.goods', 'payments.control', 'invoices.view'].some((p) => hasPermission(ctx.user, p as never));
    if (!seesAll) {
      if (!hasPermission(ctx.user, 'orders.own')) throw Errors.forbidden();
      args.push(ctx.user.id);
      where.push(`exists (select 1 from waybill_lines x join orders o on o.id = x.order_id join clients c on c.id = o.client_id
                   where x.waybill_id = w.id and (o.manager_id = $${args.length} or c.responsible_manager_id = $${args.length}))`);
    }
    const { rows } = await this.pool.query(
      `select w.id, w.number, w.status, w.created_at, w.issued_at, w.driver_name, w.driver_plate, w.returned_kind, w.blocked_at, c.name as client,
              u.full_name as created_name,
              (select array_agg(distinct o.number) from waybill_lines x join orders o on o.id = x.order_id where x.waybill_id = w.id) as orders,
              (select coalesce(sum(x.weight_kg), 0) from waybill_lines x where x.waybill_id = w.id) as kg,
              (select count(*)::int from waybill_lines x where x.waybill_id = w.id) as n
         from waybills w join clients c on c.id = w.client_id left join users u on u.id = w.created_by
        ${where.length ? `where ${where.join(' and ')}` : ''}
        order by w.created_at desc limit 300`,
      args,
    );
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      status: r.status,
      clientName: r.client,
      orders: (r.orders ?? []).sort(),
      createdAt: r.created_at.toISOString(),
      createdBy: r.created_name,
      issuedAt: r.issued_at?.toISOString() ?? null,
      driverName: r.driver_name,
      driverPlate: r.driver_plate,
      totalKg: tenthsToKg(kgToTenths(String(Number(r.kg).toFixed(1)))),
      lines: r.n,
      returnedKind: r.returned_kind,
      blocked: Boolean(r.blocked_at) && r.status === 'draft',
    }));
  }

  /** «Мои дела»: возвраты и блокировки — оформившим и ГМ, корректировки — ГМ, к выдаче — складу. */
  async attention(ctx: AuthContext): Promise<DocsAttention> {
    const out: DocsAttention = { returned: [], blocked: [], corrections: [], toIssue: 0 };
    const decide = hasPermission(ctx.user, 'approvals.decide');
    const own = !hasPermission(ctx.user, 'orders.all') && hasPermission(ctx.user, 'orders.own');
    if (decide || own) {
      const mine = own
        ? `and exists (select 1 from waybill_lines x join orders o on o.id = x.order_id join clients c on c.id = o.client_id
                        where x.waybill_id = w.id and (o.manager_id = $1 or c.responsible_manager_id = $1 or w.created_by = $1))`
        : '';
      const { rows } = await this.pool.query(
        `select w.id, w.number, w.status, w.returned_kind, w.returned_note, w.returned_at, w.blocked_at, w.blocked_info, w.created_by, c.name as client
           from waybills w join clients c on c.id = w.client_id
          where ((w.status = 'returned') or (w.status = 'draft' and w.blocked_at is not null)) ${mine}
          order by coalesce(w.returned_at, w.blocked_at)`,
        own ? [ctx.user.id] : [],
      );
      for (const r of rows) {
        // ГМ видит возвраты «Нет товара» и «Повреждён» по всем накладным (У9-20), остальное — свои.
        const gmSees = decide && (r.returned_kind === 'no_goods' || r.returned_kind === 'damaged' || r.created_by === ctx.user.id);
        if (!own && !gmSees && r.status === 'returned') continue;
        if (!own && r.status === 'draft' && r.created_by !== ctx.user.id) continue;
        if (r.status === 'returned') out.returned.push({ id: r.id, number: r.number, clientName: r.client, kind: r.returned_kind, note: r.returned_note, at: r.returned_at.toISOString() });
        else out.blocked.push({ id: r.id, number: r.number, clientName: r.client, orders: r.blocked_info ?? [], at: r.blocked_at.toISOString() });
      }
    }
    if (decide) {
      const { rows } = await this.pool.query(
        `select k.id, k.waybill_id, k.number, k.reason, k.created_at, c.name as client from waybill_corrections k join waybills w on w.id = k.waybill_id
           join clients c on c.id = w.client_id where k.status = 'pending' order by k.created_at`,
      );
      out.corrections = rows.map((r) => ({ id: r.id, waybillId: r.waybill_id, number: r.number, clientName: r.client, reason: r.reason, at: r.created_at.toISOString() }));
    }
    if (hasPermission(ctx.user, 'issue.goods')) {
      const { rows } = await this.pool.query(`select count(*)::int as n from waybills where status = 'draft'`);
      out.toIssue = rows[0].n;
    }
    return out;
  }

  // ---------- Печать ----------

  async pdf(ctx: AuthContext, id: string, lang: DocLang, htmlOnly = false): Promise<{ file: Buffer; name: string; html?: string }> {
    const w = await this.get(ctx, id);
    const { rows } = await this.pool.query(`select requisites from waybills where id = $1`, [id]);
    assertRequisites(rows[0].requisites as Requisites);
    const html = waybillHtml(w, { logo: this.printer.logo(), fontCss: this.printer.fontCss(), lang, requisites: rows[0].requisites as Requisites, issuedBy: w.issuedBy });
    if (htmlOnly) return { file: Buffer.alloc(0), name: '', html };
    return { file: await this.printer.render(html), name: `${w.number}.pdf` };
  }

  async correctionPdf(ctx: AuthContext, id: string, corrId: string, lang: DocLang): Promise<{ file: Buffer; name: string }> {
    const w = await this.get(ctx, id);
    const c = w.corrections.find((k) => k.id === corrId);
    if (!c) throw Errors.notFound();
    const { rows } = await this.pool.query(`select requisites from waybills where id = $1`, [id]);
    assertRequisites(rows[0].requisites as Requisites);
    const html = correctionHtml(w, c, { logo: this.printer.logo(), fontCss: this.printer.fontCss(), lang, requisites: rows[0].requisites as Requisites });
    return { file: await this.printer.render(html), name: `${c.number}.pdf` };
  }
}
