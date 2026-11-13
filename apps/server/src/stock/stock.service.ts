import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  allocateConsumption,
  hasPermission,
  kgToTenths,
  reserveTenths,
  sheetsToCut,
  tenthsToKg,
  type CorrectionView,
  type CutterView,
  type ReceiptView,
  type ReservationView,
  type StockRow,
  type UnitChip,
  type UnitDetails,
  type UnitState, type CorrectionKind } from '@mars/shared';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { AppError, Errors } from '../common/errors';
import type { Database } from '../db/client';
import { DB, PG_POOL } from '../db/db.tokens';
import type { Tx } from '../db/db.types';

const UUID = /^[0-9a-f-]{36}$/i;

export interface ReceiptInput {
  note: string | null;
  idempotencyKey: string | null;
  groups: Array<{
    productId: string;
    formatId: string;
    costPerKgUsd: string | null;
    units: Array<{ weightTenths: number; factoryNumber: string | null }>;
  }>;
}

export const stockConflict = (message = 'Данные склада уже изменил другой сотрудник. Обновите экран.') =>
  new AppError(HttpStatus.CONFLICT, 'CONFLICT', message);
/** Не хватает бумаги: «Доступно только N кг» (№133). */
export const notEnough = (availableKg: string) =>
  new AppError(HttpStatus.CONFLICT, 'NOT_ENOUGH', `Доступно только ${availableKg} кг`, { fields: { availableKg } });

function uniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}

/** Числа из numeric — строки «755.5»; null остаётся null. */
const kg = (v: string | null | undefined): string | null => (v == null ? null : tenthsToKg(kgToTenths(String(v))));
/** Единицы в названиях позиций — на языке сотрудника (К-4). */
const UNITS = { ru: { gsm: 'г/м²', cm: 'см', sheets: 'л.' }, 'uz-Latn': { gsm: 'g/m²', cm: 'sm', sheets: 'var.' } } as const;
type Loc = keyof typeof UNITS;
const label = (r: { m_name: string; t_name: string; density_gsm: number | null }, loc: Loc = 'ru') =>
  [r.m_name, r.t_name, r.density_gsm ? `${r.density_gsm} ${UNITS[loc].gsm}` : null].filter(Boolean).join(' ');
const fmt = (r: { width_cm: string; length_cm: string | null; sheets_per_pack: number | null }, loc: Loc = 'ru') =>
  r.length_cm
    ? `${Number(r.width_cm)}×${Number(r.length_cm)} ${UNITS[loc].cm}, ${r.sheets_per_pack} ${UNITS[loc].sheets}`
    : `${Number(r.width_cm)} ${UNITS[loc].cm}`;

const GROUP_JOIN = `
  join products p on p.id = u.product_id
  join manufacturers m on m.id = p.manufacturer_id
  join material_types t on t.id = p.type_id
  join product_formats f on f.id = u.format_id`;

/**
 * Склад-минимум (ТЗ 1.1, разделы 3.6 и 4; решения С5-1…С5-4).
 * Каждая операция — одна транзакция. Порядок блокировок всегда одинаков: сначала группа
 * «товар + формат» (замок транзакции), затем рулоны по номеру, — поэтому одновременные операции
 * не мешают друг другу и не создают взаимных блокировок.
 */
/** Разница веса со знаком: −3.0 / +5.0 (Л-13). */
const signedKg = (t: number) => `${t > 0 ? '+' : t < 0 ? '−' : ''}${tenthsToKg(Math.abs(t))}`;

/** Остановка работы над заказом: отмена (docs/26) или «Закрыть по факту» (docs/27). */
const stopOf = (status: string | undefined): 'cancel' | 'close' | null => (status === 'cancelling' ? 'cancel' : status === 'closing' ? 'close' : null);

@Injectable()
export class StockService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
  ) {}

  private seesCost(ctx: AuthContext): boolean {
    return hasPermission(ctx.user, 'prices.manage');
  }

  // ---------- Общие механизмы ----------

  /** Очередной номер документа или рулона: P-000001, R-000001, U-000001 (№50, С5-1). */
  private async nextNumber(tx: Tx, prefix: 'P' | 'R' | 'U'): Promise<string> {
    const { rows } = await tx.execute<{ v: number }>(sql`
      insert into document_sequences (prefix, next_value) values (${prefix}, 2)
      on conflict (prefix) do update set next_value = document_sequences.next_value + 1
      returning next_value - 1 as v`);
    return `${prefix}-${String(rows[0]!.v).padStart(6, '0')}`;
  }

  /** Замок группы «товар + формат» до конца транзакции: резерв, резка и корректировка группы — по очереди. */
  private async lockGroup(tx: Tx, productId: string, formatId: string): Promise<void> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${productId}:${formatId}`}, 0))`);
  }

  /** Итоги группы в десятых долях кг — внутри транзакции, после блокировки. */
  private async groupTotals(tx: Tx, productId: string, formatId: string) {
    const { rows } = await tx.execute<{ free: string; cutting: string; weight_reserved: string }>(sql`
      select
        coalesce((select sum(current_weight_kg) from stock_units where product_id = ${productId} and format_id = ${formatId} and state = 'free'), 0) as free,
        coalesce((select sum(current_weight_kg) from stock_units where product_id = ${productId} and format_id = ${formatId} and state = 'cutting'), 0) as cutting,
        coalesce((select sum(weight_kg) from reservations where product_id = ${productId} and format_id = ${formatId} and kind = 'weight' and status = 'active'), 0) as weight_reserved`);
    const r = rows[0]!;
    return { free: kgToTenths(r.free), cutting: kgToTenths(r.cutting), weightReserved: kgToTenths(r.weight_reserved) };
  }

  /** Запись движения и нового веса рулона — всегда вместе (база проверит, что они сходятся). */
  private async move(
    tx: Tx,
    ctx: AuthContext,
    unit: { id: string; current: number },
    type: 'receipt' | 'cut_take' | 'cut_return' | 'issue' | 'correction',
    newTenths: number,
    extra: { state: UnitState; reservationId?: string | null; correctionId?: string; reason?: string | null; cutterId?: string | null; takenAt?: Date | null; initial?: number },
  ): Promise<void> {
    if (newTenths < 0) throw notEnough(tenthsToKg(unit.current));
    await tx.execute(sql`
      update stock_units set
        current_weight_kg = ${tenthsToKg(newTenths)},
        state = ${extra.state},
        reservation_id = null,
        cutter_id = ${extra.cutterId ?? null},
        taken_at = ${extra.takenAt ?? null},
        initial_weight_kg = coalesce(${extra.initial === undefined ? null : tenthsToKg(extra.initial)}, initial_weight_kg),
        updated_at = now()
      where id = ${unit.id}`);
    await tx.execute(sql`
      insert into stock_movements (unit_id, type, delta_kg, weight_after_kg, reservation_id, correction_id, reason, by_id)
      values (${unit.id}, ${type}, ${tenthsToKg(newTenths - unit.current)}, ${tenthsToKg(newTenths)},
              ${extra.reservationId ?? null}, ${extra.correctionId ?? null}, ${extra.reason ?? null}, ${ctx.user.id})`);
  }

  // ---------- Поступление (У-1, №23) ----------

  async createReceipt(ctx: AuthContext, input: ReceiptInput, ip: string | null): Promise<string> {
    if (input.idempotencyKey) {
      const { rows } = await this.pool.query(`select id from receipts where idempotency_key = $1`, [input.idempotencyKey]);
      if (rows[0]) return rows[0].id; // повторное нажатие: то же поступление
    }
    // Товары и форматы — из каталога, в продаже.
    for (const g of input.groups) {
      if (!UUID.test(g.productId) || !UUID.test(g.formatId)) throw Errors.badRequest('Неверный товар');
      const { rows } = await this.pool.query(
        `select 1 from products p join product_formats f on f.product_id = p.id
          where p.id = $1 and f.id = $2 and p.active and f.active`,
        [g.productId, g.formatId],
      );
      if (!rows.length) throw Errors.badRequest('Товар или формат не найден в каталоге');
    }
    // С5-1: заводские номера не повторяются ни в этом поступлении, ни на складе.
    const factory = input.groups.flatMap((g) => g.units.map((u) => ({ productId: g.productId, n: u.factoryNumber }))).filter((x) => x.n);
    const seen = new Set<string>();
    for (const f of factory) {
      const { rows } = await this.pool.query<{ m: string }>(`select manufacturer_id as m from products where id = $1`, [f.productId]);
      const key = `${rows[0]!.m}:${f.n}`;
      if (seen.has(key)) throw this.factoryDuplicate([f.n!]);
      seen.add(key);
    }
    try {
      return await this.db.transaction(async (tx) => {
        const number = await this.nextNumber(tx, 'P');
        const { rows } = await tx.execute<{ id: string }>(sql`
          insert into receipts (number, note, idempotency_key, created_by)
          values (${number}, ${input.note}, ${input.idempotencyKey}, ${ctx.user.id}) returning id`);
        const receiptId = rows[0]!.id;
        let count = 0;
        for (const g of input.groups) {
          const { rows: gr } = await tx.execute<{ id: string; m: string; category: string }>(sql`
            with ins as (
              insert into receipt_groups (receipt_id, product_id, format_id, cost_per_kg_usd)
              values (${receiptId}, ${g.productId}, ${g.formatId}, ${g.costPerKgUsd}) returning id)
            select ins.id, p.manufacturer_id as m, p.category from ins, products p where p.id = ${g.productId}`);
          const group = gr[0]!;
          for (const u of g.units) {
            const unitNumber = await this.nextNumber(tx, group.category === 'china_sheets' ? 'U' : 'R');
            await tx.execute(sql`
              insert into stock_units (number, product_id, format_id, manufacturer_id, receipt_id, group_id,
                                       factory_number, declared_weight_kg, cost_per_kg_usd)
              values (${unitNumber}, ${g.productId}, ${g.formatId}, ${group.m}, ${receiptId}, ${group.id},
                      ${u.factoryNumber}, ${tenthsToKg(u.weightTenths)}, ${g.costPerKgUsd})`);
            count++;
          }
        }
        await this.audit.write(tx, {
          actorId: ctx.user.id,
          action: 'stock.receipt_created',
          objectType: 'receipt',
          objectId: receiptId,
          newValues: { number, units: count, groups: input.groups.length },
          ip,
        });
        return receiptId;
      });
    } catch (err) {
      if (uniqueViolation(err)) {
        // Повтор того же нажатия одновременно — вернуть уже созданное поступление.
        if (input.idempotencyKey) {
          const { rows } = await this.pool.query(`select id from receipts where idempotency_key = $1`, [input.idempotencyKey]);
          if (rows[0]) return rows[0].id;
        }
        const { rows } = await this.pool.query<{ n: string }>(
          `select u.factory_number as n from stock_units u
            where u.factory_number = any($1::text[]) and u.state not in ('cancelled', 'not_received')`,
          [factory.map((f) => f.n)],
        );
        throw this.factoryDuplicate(rows.map((r) => r.n));
      }
      throw err;
    }
  }

  private factoryDuplicate(numbers: string[]) {
    return new AppError(HttpStatus.CONFLICT, 'DUPLICATE', 'Рулон с таким заводским номером уже принят', {
      fields: { factoryNumbers: numbers.join(', ') },
    });
  }

  async cancelReceipt(ctx: AuthContext, id: string, ip: string | null): Promise<void> {
    if (!UUID.test(id)) throw Errors.notFound();
    await this.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ number: string }>(sql`
        update receipts set status = 'cancelled', decided_at = now(), decided_by = ${ctx.user.id}
         where id = ${id} and status = 'awaiting' returning number`);
      if (!rows[0]) throw stockConflict('Поступление уже проверено или отменено');
      await tx.execute(sql`update stock_units set state = 'cancelled', updated_at = now() where receipt_id = ${id}`);
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'stock.receipt_cancelled', objectType: 'receipt', objectId: id, ip });
    });
  }

  /**
   * Приёмка складом (С5-3): фактический вес каждого рулона или «не поступил».
   * На склад попадает факт; расхождения остаются в поступлении и журнале.
   */
  async confirmReceipt(
    ctx: AuthContext,
    id: string,
    lines: Array<{ unitId: string; actualTenths: number | null }>,
    ip: string | null,
  ): Promise<void> {
    if (!UUID.test(id)) throw Errors.notFound();
    await this.db.transaction(async (tx) => {
      // Одна приёмка: второй заведующий в ту же секунду получит «уже проверено».
      const { rows } = await tx.execute<{ number: string }>(sql`
        update receipts set status = 'confirmed', decided_at = now(), decided_by = ${ctx.user.id}
         where id = ${id} and status = 'awaiting' returning number`);
      if (!rows[0]) throw stockConflict('Поступление уже проверено или отменено');
      const { rows: units } = await tx.execute<{ id: string; number: string; declared: string; product_id: string; format_id: string }>(sql`
        select id, number, declared_weight_kg as declared, product_id, format_id from stock_units
         where receipt_id = ${id} order by number for update`);
      const byId = new Map(lines.map((l) => [l.unitId, l.actualTenths]));
      if (byId.size !== units.length || units.some((u) => !byId.has(u.id))) {
        throw Errors.badRequest('Отметьте каждый рулон поступления');
      }
      const discrepancies: Array<{ number: string; declared: string; actual: string | null }> = [];
      for (const u of units) {
        const actual = byId.get(u.id)!;
        const declared = kgToTenths(u.declared);
        if (actual === null) {
          await tx.execute(sql`update stock_units set state = 'not_received', updated_at = now() where id = ${u.id}`);
          discrepancies.push({ number: u.number, declared: tenthsToKg(declared), actual: null });
          continue;
        }
        await this.move(tx, ctx, { id: u.id, current: 0 }, 'receipt', actual, { state: 'free', initial: actual });
        if (actual !== declared) discrepancies.push({ number: u.number, declared: tenthsToKg(declared), actual: tenthsToKg(actual) });
      }
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'stock.receipt_confirmed',
        objectType: 'receipt',
        objectId: id,
        newValues: { number: rows[0].number, discrepancies },
        ip,
      });
    });
  }

  async receipts(ctx: AuthContext, status: 'awaiting' | 'done'): Promise<ReceiptView[]> {
    const { rows } = await this.pool.query<{ id: string }>(
      `select id from receipts where ${status === 'awaiting' ? `status = 'awaiting'` : `status <> 'awaiting'`}
        order by created_at desc limit 100`,
    );
    return Promise.all(rows.map((r) => this.receipt(ctx, r.id)));
  }

  async receipt(ctx: AuthContext, id: string): Promise<ReceiptView> {
    if (!UUID.test(id)) throw Errors.notFound();
    const { rows } = await this.pool.query(
      `select r.*, c.full_name as created_name, d.full_name as decided_name from receipts r
         left join users c on c.id = r.created_by left join users d on d.id = r.decided_by where r.id = $1`,
      [id],
    );
    const r = rows[0];
    if (!r) throw Errors.notFound();
    const { rows: groups } = await this.pool.query(
      `select g.id, g.product_id, g.format_id, g.cost_per_kg_usd, m.name as m_name, t.name as t_name, p.density_gsm,
              f.width_cm, f.length_cm, f.sheets_per_pack
         from receipt_groups g join products p on p.id = g.product_id
         join manufacturers m on m.id = p.manufacturer_id join material_types t on t.id = p.type_id
         join product_formats f on f.id = g.format_id
        where g.receipt_id = $1 order by m.name, t.name, p.density_gsm, f.width_cm`,
      [id],
    );
    const { rows: units } = await this.pool.query(
      `select id, group_id, number, factory_number, declared_weight_kg, initial_weight_kg, state from stock_units
        where receipt_id = $1 order by number`,
      [id],
    );
    const cost = this.seesCost(ctx);
    let declared = 0;
    let actual = 0;
    let disc = 0;
    for (const u of units) {
      declared += kgToTenths(u.declared_weight_kg);
      if (u.initial_weight_kg) actual += kgToTenths(u.initial_weight_kg);
      if (r.status === 'confirmed' && (u.state === 'not_received' || u.initial_weight_kg !== u.declared_weight_kg)) disc++;
    }
    return {
      id: r.id,
      number: r.number,
      status: r.status,
      note: r.note,
      createdAt: r.created_at.toISOString(),
      createdBy: r.created_name,
      decidedAt: r.decided_at?.toISOString() ?? null,
      decidedBy: r.decided_name,
      unitsCount: units.length,
      declaredKg: tenthsToKg(declared),
      actualKg: r.status === 'confirmed' ? tenthsToKg(actual) : null,
      discrepancies: disc,
      groups: groups.map((g) => ({
        id: g.id,
        productId: g.product_id,
        formatId: g.format_id,
        label: label(g, ctx.user.locale),
        format: fmt(g, ctx.user.locale),
        costPerKgUsd: cost ? g.cost_per_kg_usd : null,
        units: units
          .filter((u) => u.group_id === g.id)
          .map((u) => ({
            id: u.id,
            number: u.number,
            factoryNumber: u.factory_number,
            declaredKg: kg(u.declared_weight_kg)!,
            actualKg: kg(u.initial_weight_kg),
            state: u.state,
          })),
      })),
    };
  }

  // ---------- Наличие (№45, №47, №98) ----------

  async stock(category: string | null): Promise<StockRow[]> {
    const { rows } = await this.pool.query(
      `select u.product_id, u.format_id, p.category, m.name as m_name, t.name as t_name, p.density_gsm,
              f.width_cm, f.length_cm, f.sheets_per_pack,
              json_agg(json_build_object('id', u.id, 'number', u.number, 'kg', u.current_weight_kg,
                       'initial', u.initial_weight_kg, 'state', u.state) order by u.number) as units
         from stock_units u ${GROUP_JOIN}
        where u.state in ('free', 'reserved', 'cutting') and ($1::text is null or p.category = $1)
        group by u.product_id, u.format_id, p.category, m.name, t.name, p.density_gsm, f.width_cm, f.length_cm, f.sheets_per_pack
        order by m.name, t.name, p.density_gsm nulls first, f.width_cm, f.length_cm nulls first, f.sheets_per_pack nulls first`,
      [category],
    );
    const { rows: wr } = await this.pool.query<{ product_id: string; format_id: string; kg: string }>(
      `select product_id, format_id, sum(weight_kg) as kg from reservations
        where kind = 'weight' and status = 'active' group by product_id, format_id`,
    );
    const { rows: prices } = await this.pool.query<{ product_id: string; format_id: string | null; base_price: string }>(
      `select distinct on (product_id, format_id) product_id, format_id, base_price from price_entries
        order by product_id, format_id, id desc`,
    );
    return rows.map((r) => {
      const units: UnitChip[] = r.units.map((u: { id: string; number: string; kg: number | string; initial: number | string; state: UnitState }) => ({
        id: u.id,
        number: u.number,
        weightKg: kg(String(u.kg))!,
        state: u.state,
        partial: Number(u.kg) < Number(u.initial),
      }));
      const sum = (pred: (u: UnitChip) => boolean) => units.filter(pred).reduce((s, u) => s + kgToTenths(u.weightKg), 0);
      const total = sum(() => true);
      const reservedUnits = sum((u) => u.state === 'reserved');
      const cutting = sum((u) => u.state === 'cutting');
      const free = sum((u) => u.state === 'free');
      const w = wr.find((x) => x.product_id === r.product_id && x.format_id === r.format_id);
      const reservedWeight = w ? kgToTenths(w.kg) : 0;
      const price = prices.find((p) => p.product_id === r.product_id && p.format_id === (r.category === 'china_sheets' ? r.format_id : null));
      return {
        productId: r.product_id,
        formatId: r.format_id,
        category: r.category,
        manufacturer: r.m_name,
        type: r.t_name,
        densityGsm: r.density_gsm,
        widthCm: String(Number(r.width_cm)),
        lengthCm: r.length_cm ? String(Number(r.length_cm)) : null,
        sheetsPerPack: r.sheets_per_pack,
        units,
        totalKg: tenthsToKg(total),
        reservedUnitsKg: tenthsToKg(reservedUnits),
        reservedWeightKg: tenthsToKg(reservedWeight),
        cuttingKg: tenthsToKg(cutting),
        freeKg: tenthsToKg(total - reservedUnits - reservedWeight),
        availableForSheetsKg: tenthsToKg(free + cutting - reservedWeight),
        basePrice: price ? Number(price.base_price) : null,
      };
    });
  }

  /** Карточка рулона с историей движений (№101). */
  async unit(ctx: AuthContext, id: string): Promise<UnitDetails> {
    if (!UUID.test(id)) throw Errors.notFound();
    const { rows } = await this.pool.query(
      `select u.*, m.name as m_name, t.name as t_name, p.density_gsm, f.width_cm, f.length_cm, f.sheets_per_pack,
              r.number as receipt_number, c.full_name as cutter_name
         from stock_units u ${GROUP_JOIN}
         join receipts r on r.id = u.receipt_id left join users c on c.id = u.cutter_id
        where u.id = $1`,
      [id],
    );
    const u = rows[0];
    if (!u) throw Errors.notFound();
    const { rows: mv } = await this.pool.query(
      `select s.id, s.at, s.type, s.delta_kg, s.weight_after_kg, s.reason, b.full_name as by_name
         from stock_movements s left join users b on b.id = s.by_id where s.unit_id = $1 order by s.id desc`,
      [id],
    );
    return {
      id: u.id,
      number: u.number,
      label: label(u, ctx.user.locale),
      format: fmt(u, ctx.user.locale),
      factoryNumber: u.factory_number,
      state: u.state,
      declaredKg: kg(u.declared_weight_kg)!,
      initialKg: kg(u.initial_weight_kg),
      currentKg: kg(u.current_weight_kg)!,
      costPerKgUsd: this.seesCost(ctx) ? u.cost_per_kg_usd : null,
      receiptNumber: u.receipt_number,
      cutter: u.cutter_name,
      movements: mv.map((m) => ({
        id: String(m.id),
        at: m.at.toISOString(),
        type: m.type,
        deltaKg: kg(m.delta_kg)!,
        weightAfterKg: kg(m.weight_after_kg)!,
        by: m.by_name,
        reason: m.reason,
      })),
    };
  }

  // ---------- Резчик (У-2) ----------

  async cutterView(ctx: AuthContext): Promise<CutterView> {
    const { rows: mine } = await this.pool.query(
      `select u.id, u.number, u.current_weight_kg, u.taken_at, m.name as m_name, t.name as t_name, p.density_gsm,
              f.width_cm, f.length_cm, f.sheets_per_pack
         from stock_units u ${GROUP_JOIN}
        where u.state = 'cutting' and u.cutter_id = $1 order by u.taken_at`,
      [ctx.user.id],
    );
    // Заказы «Передан в цех», которые ждут резки (З6-3): срочные — вверху (№125).
    const { rows: waiting } = await this.pool.query(
      `select l.id, l.product_id, l.format_id, l.sheet_width_cm, l.sheet_length_cm, l.sheets, l.batch_sheets, l.made_before, o.number, o.urgent, o.status, c.name as client,
              coalesce(r.weight_kg, 0) as reserved, (select string_agg(b.number, ', ' order by b.number) from sheet_batches b where b.reserved_line_id = l.id) as batches
         from order_lines l join orders o on o.id = l.order_id join clients c on c.id = o.client_id
         left join reservations r on r.id = l.reservation_id
        where l.kind = 'sheets' and l.state = 'open' and l.fact_state in ('none', 'weight_recheck') and o.status = 'in_workshop'
          and l.sheets > l.batch_sheets
        order by o.urgent desc, o.workshop_at, l.position`,
    );
    const { rows: links } = await this.pool.query<{ unit_id: string; line_id: string }>(
      `select c.unit_id, cl.line_id from roll_cuts c join roll_cut_lines cl on cl.cut_id = c.id
        where c.returned_at is null and c.cutter_id = $1`,
      [ctx.user.id],
    );
    const { rows: mineLines } = links.length
      ? await this.pool.query(
          `select l.id, l.sheet_width_cm, l.sheet_length_cm, l.sheets, l.batch_sheets, l.made_before, o.number, o.urgent, o.status, c.name as client,
                  coalesce(r.weight_kg, 0) as reserved, (select string_agg(b.number, ', ' order by b.number) from sheet_batches b where b.reserved_line_id = l.id) as batches
             from order_lines l join orders o on o.id = l.order_id join clients c on c.id = o.client_id
             left join reservations r on r.id = l.reservation_id where l.id = any($1::uuid[])`,
          [links.map((l) => l.line_id)],
        )
      : { rows: [] as Array<Record<string, never>> };
    // Л-5: вес и количество листов вводит резчик, который резал позицию.
    // Заказ «Отменяется» (docs/26): только позиции, по которым рулон взят после последней сдачи листов.
    const { rows: facts } = await this.pool.query(
      `select l.id, l.order_id, l.sheet_width_cm, l.sheet_length_cm, l.sheets, l.fact_state, l.actual_kg, l.actual_sheets, l.made_before, l.made_before_kg, l.batch_sheets,
              o.number, o.urgent, o.status, c.name as client, coalesce(r.weight_kg, 0) as reserved, (select string_agg(b.number, ', ' order by b.number) from sheet_batches b where b.reserved_line_id = l.id) as batches
         from order_lines l join orders o on o.id = l.order_id join clients c on c.id = o.client_id
         left join reservations r on r.id = l.reservation_id
        where l.kind = 'sheets' and l.state = 'open' and l.fact_state in ('none', 'weight_recheck') and o.status in ('in_workshop', 'ready', 'cancelling', 'closing')
          and exists (select 1 from roll_cut_lines cl join roll_cuts k on k.id = cl.cut_id where cl.line_id = l.id and k.cutter_id = $1)
          and (o.status not in ('cancelling', 'closing') or l.fact_state = 'weight_recheck'
               or exists (select 1 from roll_cut_lines cl join roll_cuts k on k.id = cl.cut_id
                           where cl.line_id = l.id and k.taken_at > coalesce((select max(m.at) from sheet_measurements m
                                                                              where m.line_id = l.id and m.kind in ('fact', 'recheck', 'recut')), '-infinity'::timestamptz)))
        order by o.urgent desc, o.workshop_at, l.position`,
      [ctx.user.id],
    );
    // Целые рулоны, проданные с резкой (Л-2; ВР-6, docs/20): к оплате весь рулон, листы — для контроля.
    const { rows: rollCuts } = await this.pool.query(
      `select l.id, l.order_id, l.reservation_id, l.sheet_width_cm, l.sheet_length_cm, o.number, o.urgent, o.status, c.name as client
         from order_lines l join orders o on o.id = l.order_id join clients c on c.id = o.client_id
        where l.kind = 'rolls' and l.sheet_width_cm is not null and l.state = 'open' and l.fact_state = 'none'
          and (o.status = 'in_workshop' or (o.status in ('cancelling', 'closing') and o.workshop_at is not null))
        order by o.urgent desc, o.workshop_at, l.position`,
    );
    // Рулоны клиента при отмене или «Закрыть по факту» (docs/27): подтвердить каждый — «не трогал» или остаток.
    const { rows: reports } = await this.pool.query(
      `select l.id, l.order_id, l.reservation_id, l.sheet_width_cm, l.sheet_length_cm, l.fact_state, l.actual_sheets, l.actual_kg,
              o.number, o.status, c.name as client
         from order_lines l join orders o on o.id = l.order_id join clients c on c.id = o.client_id
        where l.kind = 'rolls' and l.sheet_width_cm is not null and l.state = 'open' and l.roll_report_at is null
          and o.status in ('cancelling', 'closing') and o.workshop_at is not null
        order by o.updated_at, l.position`,
    );
    const { rows: rollUnits } = await this.pool.query(
      `select id, number, current_weight_kg, reservation_id from stock_units where reservation_id = any($1::uuid[]) and state = 'reserved' order by number`,
      [[...rollCuts, ...reports].map((l) => l.reservation_id)],
    );
    const cm = UNITS[ctx.user.locale].cm;
    // Резчику — сколько нарезать сейчас, а не всё количество позиции: готовые листы со склада
    // и изготовленное раньше показываются отдельно (замечание по Z-000006). Расчёты не меняются.
    const toLine = (l: {
      id: string;
      sheet_width_cm: string;
      sheet_length_cm: string;
      sheets: number;
      batch_sheets: number;
      made_before: number;
      batches: string | null;
      number: string;
      urgent: boolean;
      status?: string;
      client: string;
      reserved: string;
    }) => ({
      lineId: l.id,
      orderNumber: l.number,
      urgent: l.urgent,
      clientName: l.client,
      sheet: `${Number(l.sheet_width_cm)}×${Number(l.sheet_length_cm)} ${cm}`,
      sheets: l.sheets,
      reservedKg: kg(String(l.reserved))!,
      batchSheets: Number(l.batch_sheets),
      batches: l.batches ?? null,
      madeBefore: Number(l.made_before),
      toCut: sheetsToCut(l.sheets, Number(l.batch_sheets), Number(l.made_before)),
      cancelling: l.status === 'cancelling' || l.status === 'closing',
      stop: stopOf(l.status),
    });
    // Резчик видит только свободные рулоны бумаги тех форматов, которые ждут резки —
    // «только при выборе рулона» (раздел 8 ТЗ).
    const rows = (await this.stock('roll_paper')).filter(
      (r) => r.units.some((u) => u.state === 'free') && waiting.some((w) => w.product_id === r.productId && w.format_id === r.formatId),
    );
    return {
      mine: mine.map((u) => ({
        id: u.id,
        number: u.number,
        label: label(u, ctx.user.locale),
        format: fmt(u, ctx.user.locale),
        weightKg: kg(u.current_weight_kg)!,
        takenAt: u.taken_at.toISOString(),
        lines: mineLines.filter((l) => links.some((k) => k.unit_id === u.id && k.line_id === l.id)).map(toLine),
      })),
      groups: rows.map((r) => ({
        productId: r.productId,
        formatId: r.formatId,
        label: [r.manufacturer, r.type, r.densityGsm ? `${r.densityGsm} ${UNITS[ctx.user.locale].gsm}` : null].filter(Boolean).join(' '),
        format: `${r.widthCm} ${cm}`,
        units: r.units.filter((u) => u.state === 'free'),
        orders: waiting.filter((w) => w.product_id === r.productId && w.format_id === r.formatId).map(toLine),
      })),
      facts: facts.map((l) => ({
        ...toLine(l),
        orderId: l.order_id,
        recheck: l.fact_state === 'weight_recheck',
        // При повторной проверке — что ввёл резчик в прошлый раз (без изготовленного до дорезки).
        previous: l.actual_kg ? { kg: tenthsToKg(kgToTenths(l.actual_kg) - kgToTenths(l.made_before_kg ?? '0')), sheets: l.actual_sheets - l.made_before } : null,
      })),
      rollCuts: rollCuts.map((l) => ({
        orderId: l.order_id,
        lineId: l.id,
        orderNumber: l.number,
        urgent: l.urgent,
        clientName: l.client,
        sheet: `${Number(l.sheet_width_cm)}×${Number(l.sheet_length_cm)} ${cm}`,
        units: rollUnits.filter((u) => u.reservation_id === l.reservation_id).map((u) => ({ number: u.number, weightKg: kg(u.current_weight_kg)! })),
        stop: stopOf(l.status),
      })),
      rollReports: reports.map((l) => ({
        orderId: l.order_id,
        lineId: l.id,
        orderNumber: l.number,
        clientName: l.client,
        sheet: `${Number(l.sheet_width_cm)}×${Number(l.sheet_length_cm)} ${cm}`,
        stop: stopOf(l.status) ?? 'cancel',
        factDone: l.fact_state !== 'none',
        actualSheets: l.actual_sheets ?? 0,
        actualKg: kg(l.actual_kg),
        units: rollUnits.filter((u) => u.reservation_id === l.reservation_id).map((u) => ({ id: u.id, number: u.number, weightKg: kg(u.current_weight_kg)! })),
      })),
    };
  }

  /**
   * Резчик берёт свободный рулон бумаги для выбранных заказов «Передан в цех» того же формата (З6-3).
   * Один рулон — у одного резчика (раздел 4.1). Вес до резки запоминается для расчёта расхода (З6-2).
   */
  async takeRoll(ctx: AuthContext, unitId: string, lineIds: string[], ip: string | null): Promise<void> {
    if (!UUID.test(unitId)) throw Errors.notFound();
    const ids = [...new Set(lineIds)];
    if (ids.some((x) => !UUID.test(x))) throw Errors.badRequest('Неверный заказ');
    await this.db.transaction(async (tx) => {
      const u = await this.lockUnit(tx, unitId);
      if (u.category !== 'roll_paper') throw Errors.badRequest('Резать можно только рулонную бумагу');
      if (u.state === 'cutting' && u.cutter_id === ctx.user.id) {
        // Повторное нажатие с теми же заказами — без изменений; другие заказы к начатой резке не добавляются.
        const { rows: linked } = await tx.execute<{ line_id: string }>(sql`
          select cl.line_id from roll_cut_lines cl join roll_cuts c on c.id = cl.cut_id where c.unit_id = ${u.id} and c.returned_at is null`);
        const same = linked.length === ids.length && linked.every((l) => ids.includes(l.line_id));
        if (same || ids.length === 0) return;
        throw stockConflict('Рулон уже у вас в работе для других заказов. Сначала введите остаток.');
      }
      if (u.state !== 'free') throw stockConflict('Рулон уже занят: в резерве или у другого резчика');
      if (!ids.length) throw Errors.badRequest('Выберите заказ, для которого берёте рулон');
      const { rows: lines } = await tx.execute<{ id: string; number: string }>(sql`
        select l.id, o.number from order_lines l join orders o on o.id = l.order_id
         where l.id in (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)})
           and l.kind = 'sheets' and l.state = 'open' and o.status in ('in_workshop', 'ready')
           and l.actual_kg is null and l.product_id = ${u.product_id} and l.format_id = ${u.format_id}`);
      if (lines.length !== ids.length) throw stockConflict('Заказ уже не ждёт резки этого формата. Обновите экран.');
      const before = kgToTenths(u.current);
      await this.move(tx, ctx, { id: u.id, current: before }, 'cut_take', before, {
        state: 'cutting',
        cutterId: ctx.user.id,
        takenAt: new Date(),
      });
      const { rows: cut } = await tx.execute<{ id: string }>(sql`
        insert into roll_cuts (unit_id, cutter_id, before_kg) values (${u.id}, ${ctx.user.id}, ${tenthsToKg(before)}) returning id`);
      for (const l of lines) {
        await tx.execute(sql`insert into roll_cut_lines (cut_id, line_id) values (${cut[0]!.id}, ${l.id})`);
      }
      // История заказов: резчик взял рулон (З6-3).
      await tx.execute(sql`
        insert into order_events (order_id, by_id, type, data)
        select distinct l.order_id, ${ctx.user.id}::uuid, 'cut_taken', jsonb_build_object('unit', ${u.number}::text, 'kg', ${kg(u.current)}::text)
          from order_lines l where l.id in (${sql.join(lines.map((l) => sql`${l.id}::uuid`), sql`, `)})`);
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'stock.roll_taken',
        objectType: 'unit',
        objectId: u.id,
        newValues: { number: u.number, kg: kg(u.current), orders: lines.map((l) => l.number) },
        ip,
      });
    });
  }

  /**
   * Резчик вводит остаток (У-2, №116, З6-2): вес рулона = остаток, тот же номер; 0 — рулон закрыт.
   * Расход = вес до резки − остаток. Он закрывает резерв заказов, для которых взят рулон (З6-3);
   * расход сверх их резерва уменьшает только рулон (З6-4). Без дополнительного подтверждения.
   */
  async returnRemainder(ctx: AuthContext, unitId: string, remainderTenths: number, ip: string | null): Promise<{ usedKg: string; extraKg: string }> {
    if (!UUID.test(unitId)) throw Errors.notFound();
    return this.db.transaction(async (tx) => {
      const u = await this.lockUnit(tx, unitId);
      if (u.state !== 'cutting' || u.cutter_id !== ctx.user.id) throw stockConflict('Этот рулон не у вас в работе');
      const current = kgToTenths(u.current);
      if (remainderTenths > current) {
        throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Остаток больше веса рулона', { fields: { remainderKg: tenthsToKg(current) } });
      }
      const { rows: cut } = await tx.execute<{ id: string; before_kg: string }>(sql`
        select id, before_kg from roll_cuts where unit_id = ${u.id} and returned_at is null for update`);
      await this.move(tx, ctx, { id: u.id, current }, 'cut_return', remainderTenths, {
        state: remainderTenths > 0 ? 'free' : 'used_up',
      });
      let used = current - remainderTenths;
      let extra = used;
      const orders: Array<{ number: string; shareKg: string }> = [];
      if (cut[0]) {
        used = kgToTenths(cut[0].before_kg) - remainderTenths;
        // Сколько каждой позиции ещё нужно бумаги: её резерв сейчас (под замком группы).
        const { rows: links } = await tx.execute<{ line_id: string; number: string; need: string | null; res_status: string | null }>(sql`
          select cl.line_id, o.number, r.weight_kg as need, r.status as res_status
            from roll_cut_lines cl join order_lines l on l.id = cl.line_id join orders o on o.id = l.order_id
            left join reservations r on r.id = l.reservation_id
           where cl.cut_id = ${cut[0].id} order by o.created_at, l.position`);
        const needs = links.map((l) => (l.res_status === 'active' && l.need ? kgToTenths(l.need) : 0));
        const a = allocateConsumption(used, needs);
        extra = a.extra;
        for (const [i, l] of links.entries()) {
          await tx.execute(sql`update roll_cut_lines set share_kg = ${tenthsToKg(a.shares[i]!)} where cut_id = ${cut[0].id} and line_id = ${l.line_id}`);
          orders.push({ number: l.number, shareKg: tenthsToKg(a.shares[i]!) });
          // История заказа: расход рулона и доля этого заказа (З6-2).
          await tx.execute(sql`
            insert into order_events (order_id, by_id, type, data)
            select l.order_id, ${ctx.user.id}::uuid, 'cut_returned', ${JSON.stringify({ unit: u.number, before: cut[0].before_kg, remainder: tenthsToKg(remainderTenths), used: tenthsToKg(used), share: tenthsToKg(a.shares[i]!) })}::jsonb
              from order_lines l where l.id = ${l.line_id}`);
        }
        await tx.execute(sql`
          update roll_cuts set remainder_kg = ${tenthsToKg(remainderTenths)}, used_kg = ${tenthsToKg(used)},
                 extra_kg = ${tenthsToKg(extra)}, returned_at = now() where id = ${cut[0].id}`);
        await this.recomputeLineHolds(tx, ctx, links.map((l) => l.line_id));
      }
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'stock.roll_returned',
        objectType: 'unit',
        objectId: u.id,
        newValues: { number: u.number, before: tenthsToKg(current), remainder: tenthsToKg(remainderTenths), used: tenthsToKg(used), extra: tenthsToKg(extra), orders },
        ip,
      });
      return { usedKg: tenthsToKg(used), extraKg: tenthsToKg(extra) };
    });
  }

  /** Рулоны резерва позиции под замком (вызывается под замком группы); вес — в десятых кг. */
  async lockReservedUnits(tx: Tx, reservationId: string): Promise<Array<{ id: string; number: string; current: number }>> {
    const { rows } = await tx.execute<{ id: string; number: string; current: string; state: string }>(sql`
      select id, number, current_weight_kg as current, state from stock_units where reservation_id = ${reservationId} order by number for update`);
    if (!rows.length || rows.some((u) => u.state !== 'reserved')) throw stockConflict('Рулоны позиции уже выданы или учтены');
    return rows.map((u) => ({ id: u.id, number: u.number, current: kgToTenths(u.current) }));
  }

  /**
   * Учёт рулонов клиента после резки при отмене или «Закрыть по факту» (docs/27). Вызывается под замком группы и рулонов.
   *  - «не трогал» (remainder = null): рулон свободен с прежним весом, движений нет;
   *  - остаток: запись резки «рулон клиента» без времени начала (неизвестно), со временем ввода и резчиком;
   *    одно движение «возврат после резки» (вес до → остаток); остаток > 0 — рулон свободен, 0 — израсходован.
   * Резерв позиции закрывается: «выполнен», если бумага израсходована, иначе «отменён».
   */
  async reportClientRolls(
    tx: Tx,
    ctx: AuthContext,
    reservationId: string,
    lineId: string,
    entries: Array<{ id: string; number: string; current: number; remainder: number | null }>,
    reason: string,
  ): Promise<Array<{ unit: string; untouched: boolean; before: string; remainder: string; used: string }>> {
    const out: Array<{ unit: string; untouched: boolean; before: string; remainder: string; used: string }> = [];
    let used = 0;
    for (const e of entries) {
      if (e.remainder === null) {
        await tx.execute(sql`update stock_units set state = 'free', reservation_id = null, updated_at = now() where id = ${e.id} and state = 'reserved'`);
        out.push({ unit: e.number, untouched: true, before: tenthsToKg(e.current), remainder: tenthsToKg(e.current), used: '0.0' });
        continue;
      }
      const u = e.current - e.remainder;
      used += u;
      const { rows: cut } = await tx.execute<{ id: string }>(sql`
        insert into roll_cuts (unit_id, cutter_id, before_kg, kind, taken_at, remainder_kg, used_kg, extra_kg, returned_at)
        values (${e.id}, ${ctx.user.id}, ${tenthsToKg(e.current)}, 'client_roll', null, ${tenthsToKg(e.remainder)}, ${tenthsToKg(u)}, '0', now())
        returning id`);
      await tx.execute(sql`insert into roll_cut_lines (cut_id, line_id, share_kg) values (${cut[0]!.id}, ${lineId}, ${tenthsToKg(u)})`);
      await this.move(tx, ctx, { id: e.id, current: e.current }, 'cut_return', e.remainder, {
        state: e.remainder > 0 ? 'free' : 'used_up',
        reservationId,
        reason: `${reason}: рулон клиента, остаток после резки (время начала резки не зафиксировано)`,
      });
      out.push({ unit: e.number, untouched: false, before: tenthsToKg(e.current), remainder: tenthsToKg(e.remainder), used: tenthsToKg(u) });
    }
    await tx.execute(sql`
      update reservations set status = ${used > 0 ? 'done' : 'cancelled'}, closed_at = now(), closed_by = ${ctx.user.id}, close_reason = ${reason}
       where id = ${reservationId} and status = 'active'`);
    await this.audit.write(tx, {
      actorId: ctx.user.id,
      action: 'stock.client_rolls_reported',
      objectType: 'reservation',
      objectId: reservationId,
      newValues: { line: lineId, units: out, usedKg: tenthsToKg(used) },
      reason,
    });
    return out;
  }

  /** Блокировка рулона вместе с замком его группы (порядок: группа → рулон). */
  private async lockUnit(tx: Tx, unitId: string) {
    const { rows: g } = await tx.execute<{ product_id: string; format_id: string }>(sql`select product_id, format_id from stock_units where id = ${unitId}`);
    if (!g[0]) throw Errors.notFound();
    await this.lockGroup(tx, g[0].product_id, g[0].format_id);
    const { rows } = await tx.execute<{
      id: string;
      number: string;
      state: UnitState;
      current: string;
      cutter_id: string | null;
      reservation_id: string | null;
      category: string;
      product_id: string;
      format_id: string;
    }>(sql`
      select u.id, u.number, u.state, u.current_weight_kg as current, u.cutter_id, u.reservation_id, p.category, u.product_id, u.format_id
        from stock_units u join products p on p.id = u.product_id where u.id = ${unitId} for update of u`);
    return rows[0]!;
  }

  // ---------- Резервы (О-1, №133, раздел 4.2; С5-4) — используются модулем «Заказы» ----------

  /**
   * Резерв конкретных рулонов (продажа целыми, О-4). Неделимая операция с блокировкой:
   * второй менеджер получит «Доступно только N» (№133). Целый рулон продаётся, только если
   * остаток группы покрывает резервы под листы (раздел 4.2).
   */
  async reserveUnits(
    ctx: AuthContext,
    input: { unitIds: string[]; expiresAt: Date; orderRef: string | null; note: string | null; idempotencyKey: string | null },
    ip: string | null,
  ): Promise<string> {
    return this.db.transaction(async (tx) => {
      if (input.idempotencyKey) {
        const { rows } = await tx.execute<{ id: string }>(sql`select id from reservations where idempotency_key = ${input.idempotencyKey}`);
        if (rows[0]) return rows[0].id;
      }
      return (await this.reserveUnitsIn(tx, ctx, { ...input, orderId: null }, ip)).id;
    });
  }

  /** Замки нескольких групп — всегда в одном порядке, чтобы операции не ждали друг друга по кругу. */
  async lockGroups(tx: Tx, groups: Array<{ productId: string; formatId: string }>): Promise<void> {
    const keys = [...new Set(groups.map((g) => `${g.productId}:${g.formatId}`))].sort();
    for (const k of keys) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${k}, 0))`);
  }

  /**
   * Резерв конкретных рулонов внутри транзакции заказа. Целый рулон продаётся, только если
   * остаток группы покрывает резервы под листы (раздел 4.2) и нет нехватки (З6-4).
   */
  async reserveUnitsIn(
    tx: Tx,
    ctx: AuthContext,
    input: { unitIds: string[]; expiresAt: Date | null; orderRef: string | null; orderId: string | null; note: string | null; idempotencyKey: string | null },
    ip: string | null,
  ): Promise<{ id: string; units: Array<{ id: string; number: string; current: string }> }> {
    const ids = [...new Set(input.unitIds)].sort();
    if (!ids.length || ids.some((x) => !UUID.test(x))) throw Errors.badRequest('Не выбраны рулоны');
    const { rows: groups } = await tx.execute<{ product_id: string; format_id: string }>(sql`
      select distinct product_id, format_id from stock_units where id in (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)})`);
    if (groups.length !== 1) throw Errors.badRequest('В одном резерве — рулоны одного товара и формата');
    const g = groups[0]!;
    await this.lockGroup(tx, g.product_id, g.format_id);
    const { rows: units } = await tx.execute<{ id: string; number: string; state: string; current: string }>(sql`
      select id, number, state, current_weight_kg as current from stock_units
       where id in (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)}) order by number for update`);
    if (units.length !== ids.length) throw Errors.notFound();
    const busy = units.filter((u) => u.state !== 'free');
    if (busy.length) throw stockConflict(`Рулон уже занят: ${busy.map((u) => u.number).join(', ')}`);
    const t = await this.groupTotals(tx, g.product_id, g.format_id);
    const taking = units.reduce((s, u) => s + kgToTenths(u.current), 0);
    if (t.free + t.cutting - taking < t.weightReserved) throw notEnough(tenthsToKg(Math.max(t.free + t.cutting - t.weightReserved, 0)));
    const { rows: res } = await tx.execute<{ id: string }>(sql`
      insert into reservations (kind, product_id, format_id, order_ref, order_id, note, expires_at, idempotency_key, created_by)
      values ('units', ${g.product_id}, ${g.format_id}, ${input.orderRef}, ${input.orderId}, ${input.note}, ${input.expiresAt}, ${input.idempotencyKey}, ${ctx.user.id})
      returning id`);
    const reservationId = res[0]!.id;
    await tx.execute(sql`
      update stock_units set state = 'reserved', reservation_id = ${reservationId}, updated_at = now()
       where id in (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)})`);
    await this.audit.write(tx, {
      actorId: ctx.user.id,
      action: 'stock.reserved',
      objectType: 'reservation',
      objectId: reservationId,
      newValues: { units: units.map((u) => u.number), kg: tenthsToKg(taking), expiresAt: input.expiresAt?.toISOString() ?? null, orderRef: input.orderRef },
      ip,
    });
    return { id: reservationId, units };
  }

  /**
   * Подбор рулонов программой (З6-5): count свободных рулонов группы, сначала самые давние
   * по поступлению. Вызывается после замка группы.
   */
  async pickUnitsIn(tx: Tx, productId: string, formatId: string, count: number): Promise<string[]> {
    const { rows } = await tx.execute<{ id: string }>(sql`
      select u.id from stock_units u join receipts r on r.id = u.receipt_id
       where u.product_id = ${productId} and u.format_id = ${formatId} and u.state = 'free'
       order by r.decided_at, u.number limit ${count}`);
    if (rows.length < count) {
      const { rows: n } = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from stock_units where product_id = ${productId} and format_id = ${formatId} and state = 'free'`);
      throw new AppError(HttpStatus.CONFLICT, 'NOT_ENOUGH', `Свободно только ${n[0]!.n} шт.`, { fields: { availableCount: String(n[0]!.n) } });
    }
    return rows.map((r) => r.id);
  }

  /** Резерв веса под листы в группе «товар + формат» (раздел 4.2). */
  async reserveWeight(
    ctx: AuthContext,
    input: { productId: string; formatId: string; weightTenths: number; expiresAt: Date; orderRef: string | null; note: string | null; idempotencyKey: string | null },
    ip: string | null,
  ): Promise<string> {
    return this.db.transaction(async (tx) => {
      if (input.idempotencyKey) {
        const { rows } = await tx.execute<{ id: string }>(sql`select id from reservations where idempotency_key = ${input.idempotencyKey}`);
        if (rows[0]) return rows[0].id;
      }
      return this.reserveWeightIn(tx, ctx, { ...input, orderId: null }, ip);
    });
  }

  async reserveWeightIn(
    tx: Tx,
    ctx: AuthContext,
    input: { productId: string; formatId: string; weightTenths: number; expiresAt: Date | null; orderRef: string | null; orderId: string | null; note: string | null; idempotencyKey: string | null },
    ip: string | null,
  ): Promise<string> {
    if (input.weightTenths <= 0) throw Errors.badRequest('Вес должен быть больше нуля');
    await this.lockGroup(tx, input.productId, input.formatId);
    const t = await this.groupTotals(tx, input.productId, input.formatId);
    const available = t.free + t.cutting - t.weightReserved;
    if (input.weightTenths > available) throw notEnough(tenthsToKg(Math.max(available, 0)));
    const { rows } = await tx.execute<{ id: string }>(sql`
      insert into reservations (kind, product_id, format_id, weight_kg, order_ref, order_id, note, expires_at, idempotency_key, created_by)
      values ('weight', ${input.productId}, ${input.formatId}, ${tenthsToKg(input.weightTenths)}, ${input.orderRef}, ${input.orderId}, ${input.note},
              ${input.expiresAt}, ${input.idempotencyKey}, ${ctx.user.id}) returning id`);
    await this.audit.write(tx, {
      actorId: ctx.user.id,
      action: 'stock.reserved',
      objectType: 'reservation',
      objectId: rows[0]!.id,
      newValues: { kg: tenthsToKg(input.weightTenths), expiresAt: input.expiresAt?.toISOString() ?? null, orderRef: input.orderRef },
      ip,
    });
    return rows[0]!.id;
  }

  /** Снять резерв заказа при изменении или отмене: рулоны свободны (вызывается под замком группы). */
  async releaseIn(tx: Tx, ctx: AuthContext, reservationId: string, reason: string): Promise<void> {
    await tx.execute(sql`update stock_units set state = 'free', reservation_id = null, updated_at = now() where reservation_id = ${reservationId} and state = 'reserved'`);
    await tx.execute(sql`
      update reservations set status = 'cancelled', closed_at = now(), closed_by = ${ctx.user.id}, close_reason = ${reason}
       where id = ${reservationId} and status = 'active'`);
  }

  /**
   * Резерв позиции «листы на резку» (раздел «Как работает связь» в docs/14):
   *  - до ввода фактического веса: теоретический вес − учтённый расход рулонов;
   *  - после ввода веса, пока рулон позиции в резке: факт − учтённый расход (раздел 4.3 ТЗ);
   *  - после ввода веса, когда все рулоны позиции возвращены: 0 — бумага уже списана с рулонов;
   *  - позиция отменена или заказ «Отменяется» / «Закрывается» (docs/26, docs/27): держится, пока её рулон в резке, затем снимается.
   * Вызывается под замком группы позиции.
   */
  async recomputeLineHolds(tx: Tx, ctx: AuthContext, lineIds: string[]): Promise<void> {
    if (!lineIds.length) return;
    const { rows } = await tx.execute<{
      id: string;
      state: string;
      theoretical_kg: string;
      actual_kg: string | null;
      reservation_id: string;
      res_status: string;
      covered: string;
      open_cuts: number;
      cuts: number;
      order_status: string;
    }>(sql`
      select l.id, l.state, coalesce(l.cut_theoretical_kg, l.theoretical_kg) as theoretical_kg, l.actual_kg, l.reservation_id, r.status as res_status,
             coalesce((select sum(cl.share_kg) from roll_cut_lines cl where cl.line_id = l.id and cl.share_kg is not null), 0) as covered,
             (select count(*)::int from roll_cut_lines cl join roll_cuts c on c.id = cl.cut_id where cl.line_id = l.id and c.returned_at is null) as open_cuts,
             (select count(*)::int from roll_cut_lines cl where cl.line_id = l.id) as cuts,
             (select o.status from orders o where o.id = l.order_id) as order_status
        from order_lines l join reservations r on r.id = l.reservation_id
       where l.id in (${sql.join(lineIds.map((i) => sql`${i}::uuid`), sql`, `)}) and l.kind = 'sheets'
       for no key update of r`);
    for (const l of rows) {
      if (l.res_status !== 'active') continue;
      const base = l.actual_kg !== null ? kgToTenths(l.actual_kg) : reserveTenths(l.theoretical_kg);
      const left = Math.max(0, base - kgToTenths(l.covered));
      // Заказ отменяется: резать дальше не будут — бумага, не ушедшая в резку, освобождается, как только рулоны вернулись.
      const gone = l.state === 'cancelled' || l.state === 'replaced' || l.order_status === 'cancelling' || l.order_status === 'closing';
      if (gone && l.open_cuts === 0) {
        await tx.execute(sql`
          update reservations set status = 'cancelled', closed_at = now(), closed_by = ${ctx.user.id},
                 close_reason = coalesce(close_reason, 'Позиция отменена') where id = ${l.reservation_id}`);
      } else if (!gone && l.actual_kg !== null && l.cuts > 0 && l.open_cuts === 0) {
        await tx.execute(sql`
          update reservations set weight_kg = 0, status = 'done', closed_at = now(), closed_by = ${ctx.user.id}
           where id = ${l.reservation_id}`);
      } else {
        await tx.execute(sql`update reservations set weight_kg = ${tenthsToKg(left)} where id = ${l.reservation_id}`);
      }
    }
  }

  private async lockReservation(tx: Tx, id: string) {
    if (!UUID.test(id)) throw Errors.notFound();
    const { rows: g } = await tx.execute<{ product_id: string; format_id: string }>(sql`select product_id, format_id from reservations where id = ${id}`);
    if (!g[0]) throw Errors.notFound();
    await this.lockGroup(tx, g[0].product_id, g[0].format_id);
    const { rows } = await tx.execute<{ id: string; kind: string; status: string; weight_kg: string | null; order_id: string | null; expires_at: Date | null }>(sql`
      select id, kind, status, weight_kg, order_id, expires_at from reservations where id = ${id} for no key update`);
    return rows[0]!;
  }

  /** Продление срока (С5-4): просроченный резерв не исчезает, главный менеджер продлевает или отменяет. */
  async extendReservation(ctx: AuthContext, id: string, expiresAt: Date, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const r = await this.lockReservation(tx, id);
      if (r.status !== 'active') throw stockConflict('Резерв уже закрыт');
      if (r.expires_at === null) throw Errors.badRequest('Заказ в цеху: резерв действует без срока (З6-6)');
      // Резервы одного заказа продлеваются вместе (З6-1).
      if (r.order_id) {
        await tx.execute(sql`update reservations set expires_at = ${expiresAt} where order_id = ${r.order_id} and status = 'active' and expires_at is not null`);
        await tx.execute(sql`insert into order_events (order_id, by_id, type, data) values (${r.order_id}, ${ctx.user.id}, 'extended', ${JSON.stringify({ until: expiresAt.toISOString() })}::jsonb)`);
      }
      await tx.execute(sql`update reservations set expires_at = ${expiresAt} where id = ${id}`);
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'stock.reservation_extended', objectType: 'reservation', objectId: id, newValues: { expiresAt: expiresAt.toISOString() }, ip });
    });
  }

  /** Отмена резерва: рулоны снова свободны. */
  async cancelReservation(ctx: AuthContext, id: string, reason: string, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const r = await this.lockReservation(tx, id);
      if (r.status !== 'active') throw stockConflict('Резерв уже закрыт');
      // Резерв заказа без заказа не бывает (О-1): его снимает отмена заказа.
      if (r.order_id) throw Errors.badRequest('Резерв заказа снимается отменой заказа');
      await tx.execute(sql`update stock_units set state = 'free', reservation_id = null, updated_at = now() where reservation_id = ${id} and state = 'reserved'`);
      await tx.execute(sql`update reservations set status = 'cancelled', closed_at = now(), closed_by = ${ctx.user.id}, close_reason = ${reason} where id = ${id}`);
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'stock.reservation_cancelled', objectType: 'reservation', objectId: id, reason, ip });
    });
  }

  /**
   * Выдача клиенту (Р-06): заведующий складом подтверждает, рулоны списываются целиком, резерв закрыт.
   * Двойная выдача невозможна: второй получит «уже выдан» (T-34).
   */
  async issueReservation(ctx: AuthContext, id: string, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const r = await this.lockReservation(tx, id);
      if (r.status !== 'active') throw stockConflict('Резерв уже выдан или отменён');
      if (r.order_id) throw Errors.badRequest('Заказ выдаётся целиком или частями в разделе «Выдача заказов»');
      if (r.kind !== 'units') throw Errors.badRequest('Резерв под листы выдаётся после резки (шаг «Заказы»)');
      const { rows: units } = await tx.execute<{ id: string; number: string; current: string }>(sql`
        select id, number, current_weight_kg as current from stock_units where reservation_id = ${id} order by number for update`);
      for (const u of units) {
        await this.move(tx, ctx, { id: u.id, current: kgToTenths(u.current) }, 'issue', 0, { state: 'issued', reservationId: id });
      }
      await tx.execute(sql`update reservations set status = 'issued', closed_at = now(), closed_by = ${ctx.user.id} where id = ${id}`);
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'stock.issued',
        objectType: 'reservation',
        objectId: id,
        newValues: { units: units.map((u) => u.number), kg: tenthsToKg(units.reduce((s, u) => s + kgToTenths(u.current), 0)) },
        ip,
      });
    });
  }

  /** Выдача рулонов резерва заказа внутри транзакции заказа (рулоны списываются целиком). */
  async issueIn(tx: Tx, ctx: AuthContext, reservationId: string): Promise<{ units: string[]; kg: string }> {
    const r = await this.lockReservation(tx, reservationId);
    if (r.status !== 'active' || r.kind !== 'units') throw stockConflict('Резерв уже выдан или отменён');
    const { rows: units } = await tx.execute<{ id: string; number: string; current: string }>(sql`
      select id, number, current_weight_kg as current from stock_units where reservation_id = ${reservationId} order by number for update`);
    for (const u of units) {
      await this.move(tx, ctx, { id: u.id, current: kgToTenths(u.current) }, 'issue', 0, { state: 'issued', reservationId });
    }
    await tx.execute(sql`update reservations set status = 'issued', closed_at = now(), closed_by = ${ctx.user.id} where id = ${reservationId}`);
    const total = tenthsToKg(units.reduce((s, u) => s + kgToTenths(u.current), 0));
    await this.audit.write(tx, { actorId: ctx.user.id, action: 'stock.issued', objectType: 'reservation', objectId: reservationId, newValues: { units: units.map((u) => u.number), kg: total } });
    return { units: units.map((u) => u.number), kg: total };
  }

  async reservations(ctx: AuthContext): Promise<ReservationView[]> {
    const { rows } = await this.pool.query(
      `select r.*, m.name as m_name, t.name as t_name, p.density_gsm, f.width_cm, f.length_cm, f.sheets_per_pack, c.full_name as created_name,
              coalesce((select json_agg(json_build_object('id', u.id, 'number', u.number, 'kg', u.current_weight_kg) order by u.number)
                          from stock_units u where u.reservation_id = r.id), '[]') as units
         from reservations r join products p on p.id = r.product_id
         join manufacturers m on m.id = p.manufacturer_id join material_types t on t.id = p.type_id
         join product_formats f on f.id = r.format_id left join users c on c.id = r.created_by
        where r.status = 'active' order by r.expires_at nulls last, r.created_at`,
    );
    return rows.map((r) => {
      const units = (r.units as Array<{ id: string; number: string; kg: number | string }>).map((u) => ({ id: u.id, number: u.number, weightKg: kg(String(u.kg))! }));
      return {
        id: r.id,
        kind: r.kind,
        label: label(r, ctx.user.locale),
        format: fmt(r, ctx.user.locale),
        weightKg: r.kind === 'weight' ? kg(r.weight_kg)! : tenthsToKg(units.reduce((s, u) => s + kgToTenths(u.weightKg), 0)),
        units,
        orderRef: r.order_ref,
        orderId: r.order_id,
        note: r.note,
        status: r.status,
        expiresAt: r.expires_at?.toISOString() ?? null,
        expired: r.expires_at !== null && r.expires_at.getTime() < Date.now(),
        createdAt: r.created_at.toISOString(),
        createdBy: r.created_name,
      };
    });
  }

  // ---------- Корректировка (№33, №141–142) ----------

  /**
   * Запрос корректировки (Л-13). Вид «stock» — складское расхождение свободного или израсходованного
   * рулона. Вид «production» — ошибка остатка, введённого резчиком: рулон после последней резки
   * не менялся, а заказ этой резки ещё не выдан и не закрыт. В обоих видах закрытые заказы, расход,
   * суммы и платежи не пересчитываются.
   */
  async requestCorrection(ctx: AuthContext, unitId: string, newTenths: number, reason: string, ip: string | null, kind: CorrectionKind = 'stock'): Promise<string> {
    if (!UUID.test(unitId)) throw Errors.notFound();
    const { rows: u } = await this.pool.query<{ state: UnitState; current: string; number: string }>(
      `select state, current_weight_kg as current, number from stock_units where id = $1`,
      [unitId],
    );
    if (!u[0]) throw Errors.notFound();
    if (u[0].state !== 'free' && u[0].state !== 'used_up') {
      throw Errors.badRequest('Корректируется свободный или израсходованный рулон. Рулон в резерве или в резке сначала освобождают.');
    }
    if (kgToTenths(u[0].current) === newTenths) throw Errors.badRequest('Новый вес совпадает с текущим');
    let cutId: string | null = null;
    if (kind === 'production') {
      const { rows: last } = await this.pool.query<{ type: string; cut_id: string | null; open: number }>(
        `select m.type,
                (select c.id from roll_cuts c where c.unit_id = $1 and c.returned_at is not null order by c.returned_at desc limit 1) as cut_id,
                (select count(*)::int from roll_cuts c join roll_cut_lines cl on cl.cut_id = c.id join order_lines l on l.id = cl.line_id
                   join orders o on o.id = l.order_id
                  where c.id = (select c2.id from roll_cuts c2 where c2.unit_id = $1 and c2.returned_at is not null order by c2.returned_at desc limit 1)
                    and o.status in ('in_workshop', 'ready', 'cancelling', 'closing')) as open
           from stock_movements m where m.unit_id = $1 order by m.id desc limit 1`,
        [unitId],
      );
      if (!last[0] || last[0].type !== 'cut_return' || !last[0].cut_id) throw Errors.badRequest('Ошибка остатка исправляется сразу после резки: после неё рулон уже менялся');
      if (last[0].open === 0) throw Errors.badRequest('Заказы этой резки уже выданы или закрыты — это складское расхождение');
      cutId = last[0].cut_id;
    }
    try {
      return await this.db.transaction(async (tx) => {
        const { rows } = await tx.execute<{ id: string }>(sql`
          insert into stock_corrections (unit_id, expected_weight_kg, new_weight_kg, reason, kind, cut_id, requested_by)
          values (${unitId}, ${u[0]!.current}, ${tenthsToKg(newTenths)}, ${reason}, ${kind}, ${cutId}, ${ctx.user.id}) returning id`);
        await this.audit.write(tx, {
          actorId: ctx.user.id,
          action: 'stock.correction_requested',
          objectType: 'unit',
          objectId: unitId,
          oldValues: { kg: kg(u[0]!.current) },
          newValues: { kg: tenthsToKg(newTenths), number: u[0]!.number, kind, diffKg: signedKg(newTenths - kgToTenths(u[0]!.current)) },
          reason,
          ip,
        });
        return rows[0]!.id;
      });
    } catch (err) {
      if (uniqueViolation(err)) throw stockConflict('По этому рулону уже ждёт решения другая корректировка');
      throw err;
    }
  }

  /**
   * Решение главного менеджера. Подтверждение меняет вес движением «корректировка», история
   * сохраняется. Если вес рулона изменился после запроса — корректировка не применяется.
   */
  async decideCorrection(ctx: AuthContext, id: string, confirm: boolean, note: string | null, ip: string | null): Promise<void> {
    if (!UUID.test(id)) throw Errors.notFound();
    await this.db.transaction(async (tx) => {
      const { rows: c } = await tx.execute<{ unit_id: string; expected: string; new_kg: string; reason: string; status: string }>(sql`
        select unit_id, expected_weight_kg as expected, new_weight_kg as new_kg, reason, status from stock_corrections where id = ${id}`);
      if (!c[0]) throw Errors.notFound();
      const u = await this.lockUnit(tx, c[0].unit_id);
      const { rows: locked } = await tx.execute<{ status: string }>(sql`select status from stock_corrections where id = ${id} for update`);
      if (locked[0]!.status !== 'pending') throw stockConflict('Корректировка уже рассмотрена');
      if (confirm) {
        if (kgToTenths(u.current) !== kgToTenths(c[0].expected) || (u.state !== 'free' && u.state !== 'used_up')) {
          throw stockConflict('После запроса рулон изменился. Отклоните корректировку и попросите склад ввести её заново.');
        }
        const next = kgToTenths(c[0].new_kg);
        // Уменьшение не должно оставить резервы под листы без бумаги (отрицательный свободный остаток, №60).
        // Увеличение разрешено всегда: оно только уменьшает нехватку (З6-4).
        const t = await this.groupTotals(tx, u.product_id, u.format_id);
        const before = u.state === 'free' ? kgToTenths(u.current) : 0;
        if (next < before && t.free - before + next + t.cutting < t.weightReserved) {
          throw notEnough(tenthsToKg(Math.max(t.free + t.cutting - t.weightReserved, 0)));
        }
        await this.move(tx, ctx, { id: u.id, current: kgToTenths(u.current) }, 'correction', next, {
          state: next > 0 ? 'free' : 'used_up',
          correctionId: id,
          reason: c[0].reason,
        });
      }
      await tx.execute(sql`
        update stock_corrections set status = ${confirm ? 'confirmed' : 'rejected'}, decided_at = now(), decided_by = ${ctx.user.id},
               decision_note = ${note} where id = ${id}`);
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: confirm ? 'stock.correction_confirmed' : 'stock.correction_rejected',
        objectType: 'unit',
        objectId: u.id,
        oldValues: { kg: kg(u.current) },
        newValues: { kg: confirm ? kg(c[0].new_kg) : kg(u.current), number: u.number, diffKg: signedKg(kgToTenths(c[0].new_kg) - kgToTenths(c[0].expected)) },
        reason: note ?? undefined,
        ip,
      });
    });
  }

  async corrections(ctx: AuthContext, status: 'pending' | 'done'): Promise<CorrectionView[]> {
    const { rows } = await this.pool.query(
      `select c.*, u.number, u.current_weight_kg, m.name as m_name, t.name as t_name, p.density_gsm, f.width_cm, f.length_cm, f.sheets_per_pack,
              q.full_name as requested_name, d.full_name as decided_name,
              (select coalesce(array_agg(distinct o.number), '{}') from roll_cut_lines cl join order_lines l on l.id = cl.line_id
                 join orders o on o.id = l.order_id where cl.cut_id = c.cut_id) as order_numbers
         from stock_corrections c join stock_units u on u.id = c.unit_id ${GROUP_JOIN}
         left join users q on q.id = c.requested_by left join users d on d.id = c.decided_by
        where ${status === 'pending' ? `c.status = 'pending'` : `c.status <> 'pending'`}
        order by c.requested_at desc limit 100`,
    );
    return rows.map((c) => ({
      id: c.id,
      unitId: c.unit_id,
      unitNumber: c.number,
      label: `${label(c, ctx.user.locale)} · ${fmt(c, ctx.user.locale)}`,
      expectedKg: kg(c.expected_weight_kg)!,
      currentKg: kg(c.current_weight_kg)!,
      newKg: kg(c.new_weight_kg)!,
      diffKg: signedKg(kgToTenths(c.new_weight_kg) - kgToTenths(c.expected_weight_kg)),
      kind: c.kind,
      orders: c.order_numbers ?? [],
      reason: c.reason,
      status: c.status,
      requestedAt: c.requested_at.toISOString(),
      requestedBy: c.requested_name,
      decidedBy: c.decided_name,
      decisionNote: c.decision_note,
    }));
  }

  /** Поиск рулона по номеру (свой или заводской) — для корректировки и истории. */
  async findUnit(ctx: AuthContext, q: string): Promise<Array<{ id: string; number: string; label: string; currentKg: string; state: UnitState }>> {
    const v = q.trim().toUpperCase();
    if (v.length < 2) return [];
    const { rows } = await this.pool.query(
      `select u.id, u.number, u.current_weight_kg, u.state, m.name as m_name, t.name as t_name, p.density_gsm,
              f.width_cm, f.length_cm, f.sheets_per_pack
         from stock_units u ${GROUP_JOIN}
        where (u.number like $1 or upper(u.factory_number) = $2) and u.state not in ('pending', 'cancelled', 'not_received')
        order by u.number limit 20`,
      [`%${v.replace(/[\\%_]/g, '')}%`, v],
    );
    return rows.map((u) => ({ id: u.id, number: u.number, label: `${label(u, ctx.user.locale)} · ${fmt(u, ctx.user.locale)}`, currentKg: kg(u.current_weight_kg)!, state: u.state }));
  }
}
