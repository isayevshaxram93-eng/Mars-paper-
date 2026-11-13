import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  checkDiscount,
  hasPermission,
  kgToTenths,
  managerFloor,
  priceUnitOf,
  reserveTenths,
  payableSheetsKgText,
  rawKgText,
  type SheetMeasurementView,
  sheetCountWithin,
  sheetsWeightKg,
  sheetsWeightRaw,
  sumByCount,
  sumSheets,
  SHEET_WEIGHT_TOLERANCE_KG,
  weightDeviation,
  type FactResult,
  type SheetBatchView,
  sumByWeight,
  tenthsToKg,
  type ApprovalState,
  type Category,
  type LineKind,
  type OrderEventView,
  type OrderLineView,
  type OrderRow,
  type OrderStatus,
  type OrdersAttention,
  type OrderView,
  type PriceTerms,
} from '@mars/shared';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { requireOrderAccess } from '../clients/client-access';
import { AppError, Errors } from '../common/errors';
import type { Database } from '../db/client';
import { DB, PG_POOL } from '../db/db.tokens';
import type { Tx } from '../db/db.types';
import { FinanceService } from '../finance/finance.service';
import { StockService, notEnough } from '../stock/stock.service';
import { SettingsService } from '../settings/settings.service';

const UUID = /^[0-9a-f-]{36}$/i;
const DAY = 86_400_000;

export interface LineInput {
  /** Позиция существующего заказа (при изменении): цена из заказа сохраняется (№94). */
  id: string | null;
  kind: LineKind;
  productId: string;
  formatId: string;
  /** Рулоны и пачки: конкретные (выбрал менеджер) или количество (подбирает программа, З6-5). */
  unitIds: string[] | null;
  count: number | null;
  sheetWidthCm: string | null;
  sheetLengthCm: string | null;
  sheets: number | null;
  /** Готовые партии склада, целиком (Л-8): часть заказа на листы или весь заказ. */
  batchIds: string[] | null;
  /** Скидка, сум за единицу (№93). */
  discount: number;
}

export interface OrderInput {
  clientId: string;
  urgent: boolean;
  note: string | null;
  /** null — срок резерва по умолчанию из настроек (У9-17). */
  reserveDays: number | null;
  idempotencyKey: string | null;
  lines: LineInput[];
}

export interface OrderUpdate {
  version: number;
  urgent: boolean;
  note: string | null;
  reserveDays: number | null;
  lines: LineInput[];
}

interface Prepared extends LineInput {
  category: Category;
  terms: PriceTerms;
  theoreticalKg: string | null;
  densityGsm: number | null;
  label: string;
  /** Листы из готовых партий (Л-8) и теоретический вес части на резку (резерв, решение 3). */
  batches: Array<{ id: string; sheets: number }>;
  batchSheets: number;
  cutTheoreticalKg: string | null;
  /** Вид продажи (ВР-4): с резкой — листы и целый рулон с резкой. */
  priceKind: 'plain' | 'cut' | 'pack';
}

const orderConflict = (message = 'Заказ уже изменил другой сотрудник. Обновите экран.') => new AppError(HttpStatus.CONFLICT, 'CONFLICT', message);

const UNITS = { ru: { gsm: 'г/м²', cm: 'см', sheets: 'л.' }, 'uz-Latn': { gsm: 'g/m²', cm: 'sm', sheets: 'var.' } } as const;
type Loc = keyof typeof UNITS;
const label = (r: { m_name: string; t_name: string; density_gsm: number | null }, loc: Loc) =>
  [r.m_name, r.t_name, r.density_gsm ? `${r.density_gsm} ${UNITS[loc].gsm}` : null].filter(Boolean).join(' ');
const fmt = (r: { width_cm: string; length_cm: string | null; sheets_per_pack: number | null }, loc: Loc) =>
  r.length_cm
    ? `${Number(r.width_cm)}×${Number(r.length_cm)} ${UNITS[loc].cm}, ${r.sheets_per_pack} ${UNITS[loc].sheets}`
    : `${Number(r.width_cm)} ${UNITS[loc].cm}`;
const kg = (v: string | number | null | undefined): string | null => (v == null ? null : tenthsToKg(kgToTenths(String(v))));
/** Число из numeric(…,1) или (…,3) без лишних нулей: «62.0» → «62». */
const num = (v: string | null) => (v == null ? null : String(Number(v)));

interface FactLine {
  id: string;
  kind: string;
  state: string;
  product_id: string;
  format_id: string;
  sheets: number;
  sheet_width_cm: string;
  sheet_length_cm: string;
  density_gsm: number;
  actual_kg: string | null;
  actual_sheets: number | null;
  billed_sheets: number;
  fact_state: string;
  price: number;
  sum: number;
  weighed_by: string | null;
  batch_sheets: number;
  made_before: number;
  made_before_kg: string;
  reservation_id: string | null;
}

interface Settled {
  state: string;
  sum: number;
  billedSheets: number;
}

/** Позиция требует цеха: листы с частью на резку или целый рулон с резкой (решение 5). */
const needsCut = (l: { kind: LineKind; sheets: number | null; batchSheets: number; sheetWidthCm: string | null }) =>
  (l.kind === 'sheets' && l.sheets! > l.batchSheets) || (l.kind === 'rolls' && Boolean(l.sheetWidthCm));
const needsCutRow = (l: { kind: LineKind; sheets: number | null; batch_sheets: number; sheet_width_cm: string | null }) =>
  needsCut({ kind: l.kind, sheets: l.sheets, batchSheets: l.batch_sheets, sheetWidthCm: l.sheet_width_cm });

const ACTIVE: OrderStatus[] = ['placed', 'in_workshop', 'ready', 'partially_issued'];

/**
 * Заказы (ТЗ 1.1, разделы 3.4, 4, 7; решения З6-1…З6-6). Каждое изменение — одна транзакция.
 * Порядок блокировок: строка заказа → группы «товар + формат» (по порядку) → рулоны. Складские
 * операции строку заказа не блокируют, поэтому взаимных ожиданий нет.
 */
@Injectable()
export class OrdersService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
    private readonly stock: StockService,
    private readonly finance: FinanceService,
    private readonly settings: SettingsService,
  ) {}

  private all(ctx: AuthContext) {
    return hasPermission(ctx.user, 'orders.all');
  }
  /** Цена ниже порога без запроса — только у тех, кто управляет ценами (Ц4-1, №57). */
  private approvesPrices(ctx: AuthContext) {
    return hasPermission(ctx.user, 'approvals.decide');
  }

  /** Свой заказ: оформил сам или клиент закреплён за ним (раздел 8: «Заказ — свои»). */
  async ownCheck(ctx: AuthContext, order: { manager_id: string; client_id: string }): Promise<boolean> {
    if (this.all(ctx)) return true;
    if (!hasPermission(ctx.user, 'orders.own')) return false;
    if (order.manager_id === ctx.user.id) return true;
    const { rows } = await this.pool.query(`select 1 from clients where id = $1 and responsible_manager_id = $2`, [order.client_id, ctx.user.id]);
    return rows.length > 0;
  }

  private async event(tx: Tx, ctx: AuthContext, orderId: string, type: string, data: Record<string, unknown> = {}) {
    await tx.execute(sql`insert into order_events (order_id, by_id, type, data) values (${orderId}, ${ctx.user.id}, ${type}, ${JSON.stringify(data)}::jsonb)`);
  }

  private async nextNumber(tx: Tx): Promise<string> {
    const { rows } = await tx.execute<{ v: number }>(sql`
      insert into document_sequences (prefix, next_value) values ('Z', 2)
      on conflict (prefix) do update set next_value = document_sequences.next_value + 1
      returning next_value - 1 as v`);
    return `Z-${String(rows[0]!.v).padStart(6, '0')}`;
  }

  // ---------- Подготовка позиций ----------

  /** Проверка позиций по каталогу и текущие цены (или цены из заказа при изменении, №94). */
  private async prepare(lines: LineInput[], previous: Map<string, { product_id: string; format_id: string; kind: string; base_price: number; max_discount: number; min_price: number | null; price_kind?: string }>): Promise<Prepared[]> {
    if (!lines.length) throw Errors.badRequest('Добавьте хотя бы одну позицию');
    // Одинаковые листы двумя позициями дали бы два округления веса (ВР-3): только одной позицией.
    const seen = new Set<string>();
    for (const l of lines) {
      if (l.kind !== 'sheets' || !l.sheetWidthCm || !l.sheetLengthCm) continue;
      const [a, b] = [Number(l.sheetWidthCm), Number(l.sheetLengthCm)].sort((x, y) => x - y);
      const key = `${l.productId}|${l.formatId}|${a}x${b}`;
      if (seen.has(key)) throw new AppError(HttpStatus.BAD_REQUEST, 'DUPLICATE_LINE', 'Одинаковые листы — одной позицией: объедините количество');
      seen.add(key);
    }
    const out: Prepared[] = [];
    for (const l of lines) {
      if (!UUID.test(l.productId) || !UUID.test(l.formatId)) throw Errors.badRequest('Неверный товар');
      const { rows } = await this.pool.query(
        `select p.category, p.density_gsm, p.active as p_active, f.active as f_active, f.width_cm, f.length_cm, f.sheets_per_pack,
                m.name as m_name, t.name as t_name
           from products p join product_formats f on f.product_id = p.id
           join manufacturers m on m.id = p.manufacturer_id join material_types t on t.id = p.type_id
          where p.id = $1 and f.id = $2`,
        [l.productId, l.formatId],
      );
      const p = rows[0];
      if (!p) throw Errors.badRequest('Товар или формат не найден в каталоге');
      const category = p.category as Category;
      const allowed: Record<Category, LineKind[]> = { roll_paper: ['rolls', 'sheets'], laminate: ['rolls'], china_sheets: ['packs'] };
      if (!allowed[category].includes(l.kind)) throw Errors.badRequest('Этот товар так не продаётся');
      const priceKind: Prepared['priceKind'] = l.kind === 'packs' ? 'pack' : l.kind === 'sheets' || (l.kind === 'rolls' && (l.sheetWidthCm || l.sheetLengthCm)) ? 'cut' : 'plain';
      const prev = l.id ? previous.get(l.id) : undefined;
      // Цена позиции сохраняется (№94), только если не сменился ни товар, ни вид продажи (ВР-4).
      const keep = prev && prev.product_id === l.productId && prev.format_id === l.formatId && prev.kind === l.kind && (prev.price_kind ?? priceKind) === priceKind;
      if (!keep && (!p.p_active || !p.f_active)) throw Errors.badRequest('Товар или формат снят с продажи');
      let terms: PriceTerms;
      if (keep) {
        terms = { basePrice: Number(prev.base_price), maxDiscount: Number(prev.max_discount), minPrice: prev.min_price === null ? null : Number(prev.min_price), minQtyForDiscount: null };
        const { rows: q } = await this.pool.query(
          `select min_qty_for_discount from price_entries where product_id = $1 and format_id is not distinct from $2 order by id desc limit 1`,
          [l.productId, category === 'china_sheets' ? l.formatId : null],
        );
        terms.minQtyForDiscount = q[0]?.min_qty_for_discount ?? null;
      } else {
        const { rows: pr } = await this.pool.query(
          `select base_price, max_discount, min_price, min_qty_for_discount, cut_price, cut_max_discount, cut_min_price from price_entries
            where product_id = $1 and format_id is not distinct from $2 order by id desc limit 1`,
          [l.productId, category === 'china_sheets' ? l.formatId : null],
        );
        if (!pr[0]) throw Errors.badRequest('У товара нет цены. Цену задаёт главный менеджер');
        // Листы и рулон с резкой — по цене с резкой, со своими скидкой и минимумом (ВР-4, Ц4-1).
        if (priceKind === 'cut' && pr[0].cut_price === null) {
          throw new AppError(HttpStatus.BAD_REQUEST, 'NO_CUT_PRICE', 'У товара нет цены с резкой. Её задаёт главный менеджер');
        }
        terms =
          priceKind === 'cut'
            ? {
                basePrice: Number(pr[0].cut_price),
                maxDiscount: Number(pr[0].cut_max_discount),
                minPrice: pr[0].cut_min_price === null ? null : Number(pr[0].cut_min_price),
                minQtyForDiscount: pr[0].min_qty_for_discount,
              }
            : {
                basePrice: Number(pr[0].base_price),
                maxDiscount: Number(pr[0].max_discount),
                minPrice: pr[0].min_price === null ? null : Number(pr[0].min_price),
                minQtyForDiscount: pr[0].min_qty_for_discount,
              };
      }
      if (l.discount >= terms.basePrice) throw Errors.badRequest('Скидка должна быть меньше цены');
      let theoreticalKg: string | null = null;
      if (l.kind === 'sheets') {
        if (!l.sheetWidthCm || !l.sheetLengthCm || !l.sheets) throw Errors.badRequest('Укажите размер листа и количество');
        if (!p.density_gsm) throw Errors.badRequest('У бумаги не указана плотность');
        // Лист должен помещаться в ширину рулона (одна из сторон не больше ширины).
        if (Math.min(Number(l.sheetWidthCm), Number(l.sheetLengthCm)) > Number(p.width_cm)) {
          throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Лист шире рулона', { fields: { widthCm: String(Number(p.width_cm)) } });
        }
        theoreticalKg = sheetsWeightKg(l.sheetWidthCm, l.sheetLengthCm, p.density_gsm, l.sheets);
        if (reserveTenths(theoreticalKg) <= 0) throw Errors.badRequest('Слишком маленький вес');
      } else if (!(l.unitIds?.length || (l.count && l.count > 0))) {
        throw Errors.badRequest('Выберите рулоны или укажите количество');
      }
      // Целый рулон с резкой для одного клиента (Л-2; решение владельца 9 ноября №4, docs/17): размер листа должен помещаться в рулон.
      if (l.kind === 'rolls' && (l.sheetWidthCm || l.sheetLengthCm)) {
        if (category !== 'roll_paper' || !l.sheetWidthCm || !l.sheetLengthCm) throw Errors.badRequest('Резать можно только рулонную бумагу');
        if (Math.min(Number(l.sheetWidthCm), Number(l.sheetLengthCm)) > Number(p.width_cm)) {
          throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Лист шире рулона', { fields: { widthCm: String(Number(p.width_cm)) } });
        }
      }
      if (l.kind === 'packs' && (l.sheetWidthCm || l.sheetLengthCm)) throw Errors.badRequest('Пачки не режутся');
      // Готовые партии (Л-8): только целиком, того же товара (плотности) и размера листа; не больше заказа.
      let batches: Array<{ id: string; sheets: number }> = [];
      if (l.batchIds?.length) {
        if (l.kind !== 'sheets') throw Errors.badRequest('Готовые листы добавляются к позиции «листы»');
        if (new Set(l.batchIds).size !== l.batchIds.length || l.batchIds.some((x) => !UUID.test(x))) throw Errors.badRequest('Неверная партия');
        const { rows: bs } = await this.pool.query(
          `select id, sheets, product_id, sheet_width_cm, sheet_length_cm, status, reserved_line_id from sheet_batches where id = any($1::uuid[])`,
          [l.batchIds],
        );
        if (bs.length !== l.batchIds.length) throw Errors.badRequest('Партия не найдена');
        const w = Number(l.sheetWidthCm);
        const len = Number(l.sheetLengthCm);
        for (const b of bs) {
          const same = (Number(b.sheet_width_cm) === w && Number(b.sheet_length_cm) === len) || (Number(b.sheet_width_cm) === len && Number(b.sheet_length_cm) === w);
          if (b.product_id !== l.productId || !same) throw Errors.badRequest('Партия другого товара или размера');
          if (b.status !== 'available' && !(b.status === 'reserved' && l.id && b.reserved_line_id === l.id)) throw orderConflict('Партия уже продана или в другом заказе');
        }
        batches = bs.map((b) => ({ id: b.id, sheets: Number(b.sheets) }));
      }
      const batchSheets = batches.reduce((x, b) => x + b.sheets, 0);
      if (l.kind === 'sheets' && batchSheets > l.sheets!) throw Errors.badRequest('Готовых листов больше, чем в заказе: партии продаются целиком — увеличьте количество');
      const cutTheoreticalKg = l.kind === 'sheets' && l.sheets! > batchSheets ? sheetsWeightKg(l.sheetWidthCm!, l.sheetLengthCm!, p.density_gsm, l.sheets! - batchSheets) : null;
      out.push({ ...l, category, terms, theoreticalKg, densityGsm: p.density_gsm ?? null, label: label(p, 'ru'), batches, batchSheets, cutTheoreticalKg, priceKind });
    }
    return out;
  }

  /** Резервы и суммы позиций внутри транзакции (О-1): бумага закрепляется в момент сохранения. */
  private async placeLines(
    tx: Tx,
    ctx: AuthContext,
    order: { id: string; number: string },
    lines: Prepared[],
    expiresAt: Date | null,
    startPosition: number,
    approved: Set<string>,
    ip: string | null,
  ): Promise<{ total: number; needsApproval: boolean; keptApproval: boolean; summary: Array<Record<string, unknown>> }> {
    let total = 0;
    let needsApproval = false;
    let keptApproval = false;
    const summary: Array<Record<string, unknown>> = [];
    for (const [i, l] of lines.entries()) {
      let reservationId: string | null = null;
      let qty: string;
      let sum: number;
      let unitCount: number | null = null;
      if (l.kind === 'sheets') {
        // Резерв бумаги — только на часть, которую режут (решение 3: теоретический вес, без 0,75 %).
        if (l.cutTheoreticalKg) {
          reservationId = await this.stock.reserveWeightIn(
            tx,
            ctx,
            { productId: l.productId, formatId: l.formatId, weightTenths: reserveTenths(l.cutTheoreticalKg), expiresAt, orderRef: order.number, orderId: order.id, note: null, idempotencyKey: null },
            ip,
          );
        }
        qty = tenthsToKg(reserveTenths(l.theoreticalKg!));
        // ВР-2, ВР-3: сумма = расчётный вес в целых кг × цена с резкой; округление одно на позицию.
        sum = sumSheets(sheetsWeightRaw(l.sheetWidthCm!, l.sheetLengthCm!, l.densityGsm!, l.sheets!), l.terms.basePrice - l.discount);
      } else {
        await this.stock.lockGroups(tx, [l]);
        const ids = l.unitIds?.length ? l.unitIds : await this.stock.pickUnitsIn(tx, l.productId, l.formatId, l.count!);
        const { rows: g } = await tx.execute<{ n: number }>(sql`
          select count(*)::int as n from stock_units where id in (${sql.join(ids.map((x) => sql`${x}::uuid`), sql`, `)})
             and (product_id <> ${l.productId} or format_id <> ${l.formatId})`);
        if (g[0]!.n > 0) throw Errors.badRequest('Рулоны не из этого товара и формата');
        const r = await this.stock.reserveUnitsIn(tx, ctx, { unitIds: ids, expiresAt, orderRef: order.number, orderId: order.id, note: null, idempotencyKey: null }, ip);
        reservationId = r.id;
        unitCount = r.units.length;
        const w = r.units.reduce((s, u) => s + kgToTenths(u.current), 0);
        qty = l.kind === 'packs' ? String(unitCount) : tenthsToKg(w);
        sum = l.kind === 'packs' ? sumByCount(unitCount, l.terms.basePrice - l.discount) : sumByWeight(tenthsToKg(w), l.terms.basePrice - l.discount);
      }
      const check = checkDiscount(l.terms, l.discount, qty);
      const kept = check.needsApproval && approved.has(`${l.id}:${l.discount}`);
      keptApproval ||= kept;
      needsApproval ||= check.needsApproval && !this.approvesPrices(ctx) && !kept;
      const { rows } = await tx.execute<{ id: string }>(sql`
        insert into order_lines (order_id, position, kind, product_id, format_id, pick, unit_count, sheet_width_cm, sheet_length_cm, sheets,
                                 theoretical_kg, billed_kg, billed_sheets, fact_state, batch_sheets, cut_theoretical_kg,
                                 base_price, max_discount, min_price, discount, price, floor, needs_approval, sum, reservation_id, price_kind)
        values (${order.id}, ${startPosition + i}, ${l.kind}, ${l.productId}, ${l.formatId},
                ${l.kind === 'sheets' ? null : l.unitIds?.length ? 'manual' : 'auto'}, ${unitCount},
                ${l.sheetWidthCm}, ${l.sheetLengthCm}, ${l.sheets}, ${l.theoreticalKg},
                ${l.kind === 'sheets' ? payableSheetsKgText(sheetsWeightRaw(l.sheetWidthCm!, l.sheetLengthCm!, l.densityGsm!, l.sheets!)) : null},
                ${l.kind === 'sheets' ? l.sheets : null},
                ${l.kind === 'sheets' ? (l.cutTheoreticalKg ? 'none' : 'ok') : l.kind === 'rolls' && l.sheetWidthCm ? 'none' : null},
                ${l.batchSheets}, ${l.cutTheoreticalKg},
                ${l.terms.basePrice}, ${l.terms.maxDiscount}, ${l.terms.minPrice}, ${l.discount}, ${l.terms.basePrice - l.discount},
                ${check.floor}, ${check.needsApproval}, ${sum}, ${reservationId}, ${l.priceKind}) returning id`);
      total += sum;
      if (l.batches.length) await this.reserveBatches(tx, ctx, rows[0]!.id, l.batches.map((b) => b.id));
      summary.push({ line: rows[0]!.id, kind: l.kind, item: l.label, qty, price: l.terms.basePrice - l.discount, sum, batches: l.batchSheets || undefined, cut: l.kind === 'rolls' && l.sheetWidthCm ? `${l.sheetWidthCm}×${l.sheetLengthCm}` : undefined });
    }
    return { total, needsApproval, keptApproval, summary };
  }

  /** Партии в заказ — целиком (Л-8). Под замком строк партий: одну партию нельзя продать дважды. */
  private async reserveBatches(tx: Tx, ctx: AuthContext, lineId: string, ids: string[]) {
    const { rows } = await tx.execute<{ id: string }>(sql`
      update sheet_batches set status = 'reserved', reserved_line_id = ${lineId}
       where id in (${sql.join(ids.map((x) => sql`${x}::uuid`), sql`, `)}) and status = 'available' returning id`);
    if (rows.length !== ids.length) throw orderConflict('Партия уже продана или в другом заказе. Обновите экран.');
    for (const b of rows) {
      await tx.execute(sql`insert into sheet_batch_moves (batch_id, type, sheets, by_id) select id, 'reserve', sheets, ${ctx.user.id} from sheet_batches where id = ${b.id}`);
    }
  }

  /** Партии позиции снова свободны (отмена или изменение заказа). */
  private async releaseBatches(tx: Tx, ctx: AuthContext, lineId: string) {
    const { rows } = await tx.execute<{ id: string; sheets: number }>(sql`
      update sheet_batches set status = 'available', reserved_line_id = null where reserved_line_id = ${lineId} and status = 'reserved' returning id, sheets`);
    for (const b of rows) await tx.execute(sql`insert into sheet_batch_moves (batch_id, type, sheets, by_id) values (${b.id}, 'release', ${b.sheets}, ${ctx.user.id})`);
  }

  // ---------- Оформление ----------

  async create(ctx: AuthContext, input: OrderInput, ip: string | null): Promise<string> {
    if (input.idempotencyKey) {
      const { rows } = await this.pool.query(`select id from orders where idempotency_key = $1`, [input.idempotencyKey]);
      if (rows[0]) return rows[0].id; // повторное нажатие (T-32)
    }
    const access = await requireOrderAccess(this.pool, ctx, input.clientId);
    const { rows: c } = await this.pool.query(`select status from clients where id = $1`, [input.clientId]);
    if (c[0]?.status !== 'active') throw Errors.badRequest('Заказ оформляется только для подтверждённого клиента');
    const lines = await this.prepare(input.lines, new Map());
    input = { ...input, reserveDays: input.reserveDays ?? (await this.settings.current()).reserveDaysDefault };
    try {
      return await this.db.transaction(async (tx) => {
        // К3-2: разовое разрешение гасится вместе с созданием заказа.
        if (access.source === 'one_time') {
          const { rows } = await tx.execute(sql`
            update client_access_grants set used_at = now()
             where id = (select id from client_access_grants where manager_id = ${ctx.user.id} and client_id = ${input.clientId}
                           and one_time and used_at is null and revoked_at is null order by created_at limit 1 for update)
            returning id`);
          if (!rows.length) throw orderConflict('Разовое разрешение уже использовано');
        }
        await this.stock.lockGroups(tx, lines);
        const number = await this.nextNumber(tx);
        const expiresAt = new Date(Date.now() + input.reserveDays! * DAY);
        const { rows } = await tx.execute<{ id: string }>(sql`
          insert into orders (number, client_id, manager_id, urgent, note, reserve_days, idempotency_key, created_by)
          values (${number}, ${input.clientId}, ${ctx.user.id}, ${input.urgent}, ${input.note}, ${input.reserveDays}, ${input.idempotencyKey}, ${ctx.user.id})
          returning id`);
        const order = { id: rows[0]!.id, number };
        const placed = await this.placeLines(tx, ctx, order, lines, expiresAt, 1, new Set(), ip);
        const approval: ApprovalState = placed.needsApproval ? 'pending' : 'none';
        const status: OrderStatus = !placed.needsApproval && !lines.some(needsCut) ? 'ready' : 'placed';
        await tx.execute(sql`update orders set total = ${placed.total}, approval = ${approval}, status = ${status} where id = ${order.id}`);
        if (placed.needsApproval) {
          await tx.execute(sql`insert into order_requests (order_id, kind, requested_by) values (${order.id}, 'price', ${ctx.user.id})`);
        }
        await this.event(tx, ctx, order.id, 'created', { total: placed.total, lines: placed.summary, reserveUntil: expiresAt.toISOString(), approval });
        await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.created', objectType: 'order', objectId: order.id, newValues: { number, total: placed.total, approval }, ip });
        // Аванс клиента сразу зачитывается в новый заказ, если старших долгов нет (Ф8-5, Ф8-9).
        await this.finance.settle(tx, ctx.user.id, input.clientId, `Заказ ${number}`);
        return order.id;
      });
    } catch (err) {
      const e = err as { code?: string; cause?: { code?: string } };
      if ((e?.code === '23505' || e?.cause?.code === '23505') && input.idempotencyKey) {
        const { rows } = await this.pool.query(`select id from orders where idempotency_key = $1`, [input.idempotencyKey]);
        if (rows[0]) return rows[0].id;
      }
      throw err;
    }
  }

  /**
   * Строка заказа под замком; проверка «свой заказ». Замок «no key update»: он не мешает складу
   * дописывать историю заказа (ссылка на заказ), поэтому ввод остатка резчиком и ввод веса
   * менеджером в одну секунду не ждут друг друга по кругу.
   */
  private async lockOrder(tx: Tx, ctx: AuthContext, id: string) {
    if (!UUID.test(id)) throw Errors.notFound();
    const { rows } = await tx.execute<{
      id: string;
      number: string;
      status: OrderStatus;
      approval: ApprovalState;
      manager_id: string;
      client_id: string;
      version: number;
      reserve_days: number;
      total: number;
      workshop_at: Date | null;
    }>(sql`select id, number, status, approval, manager_id, client_id, version, reserve_days, total, workshop_at from orders where id = ${id} for no key update`);
    const o = rows[0];
    if (!o) throw Errors.notFound();
    if (!(await this.ownCheck(ctx, o))) throw Errors.notFound();
    return o;
  }

  private async linesOf(tx: Tx, orderId: string) {
    const { rows } = await tx.execute<{
      id: string;
      kind: LineKind;
      product_id: string;
      format_id: string;
      state: string;
      reservation_id: string;
      base_price: number;
      max_discount: number;
      min_price: number | null;
      discount: number;
      needs_approval: boolean;
      actual_kg: string | null;
      fact_state: string | null;
      theoretical_kg: string | null;
      sheets: number | null;
      batch_sheets: number;
      sheet_width_cm: string | null;
      price: number;
      sum: number;
      roll_report_at: Date | null;
    }>(sql`select * from order_lines where order_id = ${orderId} and state in ('open', 'issued') order by position`);
    return rows;
  }

  // ---------- Изменение и отмена ----------

  /**
   * Изменение до передачи в цех и до выдачи (№134–136). Позиции заменяются в одной транзакции:
   * старые резервы снимаются, новые создаются; цены сохранённых позиций не меняются (№94).
   */
  async update(ctx: AuthContext, id: string, input: OrderUpdate, ip: string | null): Promise<void> {
    if (!UUID.test(id)) throw Errors.notFound();
    const { rows: pre } = await this.pool.query(`select product_id, format_id from order_lines where order_id = $1 and state = 'open'`, [id]);
    const { rows: prevRows } = await this.pool.query(`select id, product_id, format_id, kind, price_kind, base_price, max_discount, min_price, discount, needs_approval from order_lines where order_id = $1 and state = 'open'`, [id]);
    const prepared = await this.prepare(input.lines, new Map(prevRows.map((r) => [r.id, r])));
    input = { ...input, reserveDays: input.reserveDays ?? (await this.settings.current()).reserveDaysDefault };
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      if (o.version !== input.version) throw orderConflict();
      if (o.status !== 'placed' && o.status !== 'ready') throw Errors.badRequest('Заказ уже в цеху или выдан: изменения — через запрос главному менеджеру');
      // После цеха бумага уже списана с рулонов: изменение создало бы второй резерв (Р-09).
      if (o.workshop_at) throw Errors.badRequest('Заказ прошёл цех: изменения — через запрос главному менеджеру (Р-09)');
      await this.noActiveWaybill(tx, id);
      await this.stock.lockGroups(tx, [...pre.map((r) => ({ productId: r.product_id, formatId: r.format_id })), ...prepared]);
      const old = await this.linesOf(tx, id);
      if (old.some((l) => l.state === 'issued')) throw Errors.badRequest('Часть заказа уже выдана');
      // Одобренные главным менеджером цены остаются одобренными, если позиция и скидка не менялись.
      const approved = new Set(o.approval === 'approved' ? old.filter((l) => l.needs_approval).map((l) => `${l.id}:${Number(l.discount)}`) : []);
      for (const l of old) {
        if (l.reservation_id) await this.stock.releaseIn(tx, ctx, l.reservation_id, `Изменение заказа ${o.number}`);
        await this.releaseBatches(tx, ctx, l.id);
        await tx.execute(sql`update order_lines set state = 'replaced' where id = ${l.id}`);
      }
      const { rows: pos } = await tx.execute<{ p: number }>(sql`select coalesce(max(position), 0) as p from order_lines where order_id = ${id}`);
      const expiresAt = new Date(Date.now() + input.reserveDays! * DAY);
      const placed = await this.placeLines(tx, ctx, o, prepared, expiresAt, Number(pos[0]!.p) + 1, approved, ip);
      const approval: ApprovalState = placed.needsApproval ? 'pending' : placed.keptApproval ? 'approved' : 'none';
      const status: OrderStatus = !placed.needsApproval && !prepared.some(needsCut) ? 'ready' : 'placed';
      await tx.execute(sql`update order_requests set status = 'withdrawn', decided_at = now() where order_id = ${id} and kind = 'price' and status = 'pending'`);
      if (placed.needsApproval) await tx.execute(sql`insert into order_requests (order_id, kind, requested_by) values (${id}, 'price', ${ctx.user.id})`);
      await tx.execute(sql`
        update orders set total = ${placed.total}, approval = ${approval}, approval_note = null, status = ${status}, urgent = ${input.urgent},
               note = ${input.note}, reserve_days = ${input.reserveDays}, version = version + 1, updated_at = now() where id = ${id}`);
      await this.event(tx, ctx, id, 'updated', { totalBefore: Number(o.total), total: placed.total, lines: placed.summary, reserveUntil: expiresAt.toISOString(), approval });
      await this.finance.settleOrder(tx, ctx.user.id, id, `Изменение заказа ${o.number}`);
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.updated', objectType: 'order', objectId: id, oldValues: { total: Number(o.total) }, newValues: { total: placed.total }, ip });
    });
  }

  /**
   * Отмена с причиной (№134–136). Менеджер — до передачи в цех; главный менеджер и владелец — и в цеху.
   * Резерв снимается; если рулон заказа сейчас в резке, резерв держится до ввода остатка (З6-2).
   */
  async cancel(ctx: AuthContext, id: string, reason: string, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      await this.cancelLocked(tx, ctx, o, reason, ip);
    });
  }

  private async cancelLocked(tx: Tx, ctx: AuthContext, o: { id: string; number: string; status: OrderStatus; workshop_at: Date | null }, reason: string, ip: string | null) {
    if (!ACTIVE.includes(o.status)) throw orderConflict('Заказ уже выдан или отменён');
    if (o.status === 'partially_issued') throw Errors.badRequest('Часть заказа уже выдана');
    if ((o.status === 'in_workshop' || o.workshop_at) && !this.all(ctx)) throw Errors.badRequest('Заказ в цеху: отмена — через запрос главному менеджеру (Р-09)');
    const lines = await this.linesOf(tx, o.id);
    if (lines.some((l) => l.state === 'issued')) throw Errors.badRequest('Часть заказа уже выдана');
    await this.noActiveWaybill(tx, o.id);
    await this.stock.lockGroups(tx, lines.map((l) => ({ productId: l.product_id, formatId: l.format_id })));
    const started = await this.cutStarted(tx, o.id);
    // Резка не начиналась: прежний порядок — заказ отменяется сразу, резервы снимаются.
    if (started.size === 0) {
      await this.finishCancelLocked(tx, ctx, o, reason, ip);
      return;
    }
    // Резка началась (docs/26). Готовые партии со склада больше не нужны — сразу снова свободны.
    // Позиции, которые не резали, отменяются сразу. Нарезанные ждут резчика: сдать листы, ввести остаток.
    for (const l of lines) {
      if (started.has(l.id)) await this.releaseBatches(tx, ctx, l.id);
      else await this.dropLine(tx, ctx, l, `Отмена заказа ${o.number}`);
    }
    const pending = await this.cutterPending(tx, o.id);
    if (OrdersService.ready(pending)) {
      // Резчик уже всё сдал: ждать нечего — отмена завершается сразу, нарезанное — на склад.
      await this.finishCancelLocked(tx, ctx, o, reason, ip);
      return;
    }
    await tx.execute(sql`update order_requests set status = 'withdrawn', decided_at = now() where order_id = ${o.id} and status = 'pending'`);
    await tx.execute(sql`
      update orders set status = 'cancelling', cancel_reason = ${reason}, version = version + 1, updated_at = now() where id = ${o.id}`);
    // Бумага нарезаемых позиций, не ушедшая в резку, снимается сразу, если их рулоны уже вернулись (иначе — после остатка).
    await this.holdStarted(tx, ctx, lines, started, `Отмена заказа ${o.number}`);
    await this.event(tx, ctx, o.id, 'cancel_started', {
      reason,
      awaitingFact: pending.awaitingFact.length,
      openRolls: pending.openRolls,
      awaitingRolls: pending.awaitingRolls.length,
    });
    await this.audit.write(tx, {
      actorId: ctx.user.id,
      action: 'order.cancel_started',
      objectType: 'order',
      objectId: o.id,
      newValues: { number: o.number, ...pending },
      reason,
      ip,
    });
  }

  /** Позиция отменяется: партии со склада и резерв бумаги снимаются (резерв нарезаемой — после остатка рулона, З6-2). */
  private async dropLine(tx: Tx, ctx: AuthContext, l: { id: string; kind: string; reservation_id: string | null }, closeReason: string) {
    await tx.execute(sql`update order_lines set state = 'cancelled' where id = ${l.id}`);
    await this.releaseBatches(tx, ctx, l.id);
    if (!l.reservation_id) return;
    if (l.kind === 'sheets') {
      await tx.execute(sql`update reservations set close_reason = ${closeReason} where id = ${l.reservation_id}`);
      await this.stock.recomputeLineHolds(tx, ctx, [l.id]);
    } else {
      await this.stock.releaseIn(tx, ctx, l.reservation_id, closeReason);
    }
  }

  /**
   * Позиции заказа, по которым резка могла начаться и нужен ответ резчика:
   *  - «листы»: брали рулон, есть факт резчика или дорезка;
   *  - целый рулон с резкой (Л-2, ВР-6): заказ был в цеху. Взятия такого рулона в программе нет,
   *    поэтому начало резки неизвестно — резчик подтверждает каждый рулон (docs/27).
   */
  private async cutStarted(tx: Tx, orderId: string): Promise<Set<string>> {
    const { rows } = await tx.execute<{ id: string }>(sql`
      select l.id from order_lines l join orders o on o.id = l.order_id
       where l.order_id = ${orderId} and l.state = 'open'
         and ((l.kind = 'sheets' and (l.actual_kg is not null or l.made_before > 0 or exists (select 1 from roll_cut_lines cl where cl.line_id = l.id)))
              or (l.kind = 'rolls' and l.sheet_width_cm is not null and o.workshop_at is not null))`);
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Чего ждём от резчика перед завершением отмены (docs/26) или «Закрыть по факту» (docs/27):
   *  - awaitingFact — «листы»: рулон взят после последней сдачи листов (или листы не сданы), вес ждёт проверки
   *    или подтверждения; целый рулон с резкой из цеха — листы по позиции не сданы;
   *  - openRolls — рулоны «листов» этого заказа, которые ещё в резке (остаток не введён);
   *  - awaitingRolls — целый рулон с резкой из цеха: резчик не подтвердил каждый рулон («не трогал» или остаток).
   */
  private async cutterPending(tx: Tx | Database, orderId: string): Promise<{ awaitingFact: string[]; openRolls: string[]; awaitingRolls: string[] }> {
    const { rows: wait } = await tx.execute<{ id: string }>(sql`
      select l.id from order_lines l join orders o on o.id = l.order_id
       where l.order_id = ${orderId} and l.state = 'open'
         and ((l.kind = 'sheets'
               and (l.fact_state in ('weight_recheck', 'weight_confirm')
                    or exists (select 1 from roll_cut_lines cl join roll_cuts c on c.id = cl.cut_id
                                where cl.line_id = l.id
                                  and c.taken_at > coalesce((select max(m.at) from sheet_measurements m
                                                              where m.line_id = l.id and m.kind in ('fact', 'recheck', 'recut')), '-infinity'::timestamptz))))
              or (l.kind = 'rolls' and l.sheet_width_cm is not null and o.workshop_at is not null and l.fact_state = 'none'))
       order by l.position`);
    const { rows: rolls } = await tx.execute<{ number: string }>(sql`
      select distinct u.number from roll_cuts c join roll_cut_lines cl on cl.cut_id = c.id join stock_units u on u.id = c.unit_id
        join order_lines l on l.id = cl.line_id
       where l.order_id = ${orderId} and l.state = 'open' and c.returned_at is null order by u.number`);
    const { rows: client } = await tx.execute<{ id: string }>(sql`
      select l.id from order_lines l join orders o on o.id = l.order_id
       where l.order_id = ${orderId} and l.state = 'open' and l.kind = 'rolls' and l.sheet_width_cm is not null
         and o.workshop_at is not null and l.roll_report_at is null
       order by l.position`);
    return { awaitingFact: wait.map((r) => r.id), openRolls: rolls.map((r) => r.number), awaitingRolls: client.map((r) => r.id) };
  }

  private static ready(p: { awaitingFact: string[]; openRolls: string[]; awaitingRolls: string[] }): boolean {
    return !p.awaitingFact.length && !p.openRolls.length && !p.awaitingRolls.length;
  }

  /** Сообщение «чего ждём», если завершать рано. */
  private static pendingError(p: { awaitingFact: string[]; openRolls: string[]; awaitingRolls: string[] }): AppError | null {
    if (p.openRolls.length) return Errors.badRequest(`Сначала резчик вводит остаток рулона: ${p.openRolls.join(', ')}`);
    if (p.awaitingFact.length) return Errors.badRequest('Сначала резчик сдаёт нарезанные листы (количество и вес), отклонение веса проверяется');
    if (p.awaitingRolls.length) return Errors.badRequest('Сначала резчик подтверждает каждый рулон клиента: «не трогал» или остаток');
    return null;
  }

  /** Заказ ждёт резчика: бумага «листов», не ушедшая в резку, снимается сразу, если их рулоны вернулись. */
  private async holdStarted(tx: Tx, ctx: AuthContext, lines: Array<{ id: string; kind: string; reservation_id: string | null }>, started: Set<string>, closeReason: string) {
    const sheets = lines.filter((l) => started.has(l.id) && l.kind === 'sheets');
    for (const l of sheets) {
      if (l.reservation_id) await tx.execute(sql`update reservations set close_reason = ${closeReason} where id = ${l.reservation_id} and status = 'active'`);
    }
    await this.stock.recomputeLineHolds(tx, ctx, sheets.map((l) => l.id));
  }

  /**
   * Окончательная отмена: нарезанные листы — партией на склад готовых листов (уже принятые излишки
   * не учитываются второй раз), позиции отменяются, резервы снимаются, деньги — по Ф8-10.
   */
  private async finishCancelLocked(tx: Tx, ctx: AuthContext, o: { id: string; number: string }, reason: string, ip: string | null) {
    const open = (await this.linesOf(tx, o.id)).filter((l) => l.state === 'open');
    const stocked: string[] = [];
    for (const l of open) {
      // «Листы» и целый рулон с резкой, по которому резчик подтвердил рулоны (docs/27): нарезанное — на склад.
      // Рулоны клиента к этому моменту уже учтены резчиком (нетронутые свободны, расход списан) — dropLine их не трогает.
      if (l.kind === 'sheets' || l.roll_report_at) {
        const batch = await this.stockMade(tx, ctx, o.id, l.id, 'cancelled');
        if (batch) stocked.push(batch);
      }
      await this.dropLine(tx, ctx, l, `Отмена заказа ${o.number}`);
    }
    await tx.execute(sql`update order_requests set status = 'withdrawn', decided_at = now() where order_id = ${o.id} and status = 'pending'`);
    await tx.execute(sql`
      update orders set status = 'cancelled', cancel_reason = ${reason}, cancelled_at = now(), cancelled_by = ${ctx.user.id},
             version = version + 1, updated_at = now() where id = ${o.id}`);
    await this.event(tx, ctx, o.id, 'cancelled', stocked.length ? { reason, stocked } : { reason });
    // Оплаченный отменённый заказ: деньги возвращаются на счёт клиента и идут в другие долги (Ф8-10).
    await this.finance.settleOrder(tx, ctx.user.id, o.id, `Отмена заказа ${o.number}`);
    await this.audit.write(tx, {
      actorId: ctx.user.id,
      action: 'order.cancelled',
      objectType: 'order',
      objectId: o.id,
      newValues: stocked.length ? { number: o.number, stocked } : undefined,
      reason,
      ip,
    });
  }

  /**
   * Нарезанные этой позицией листы, которые ещё не учтены на складе, — партией на склад готовых листов (Л-7).
   * Изготовлено = факт резчика (вместе с дорезкой) или изготовленное до дорезки; минус излишки,
   * уже принятые партией при согласовании «клиент берёт заказанное». Одна партия на позицию и источник.
   */
  private async stockMade(tx: Tx, ctx: AuthContext, orderId: string, lineId: string, source: 'closed' | 'cancelled'): Promise<string | null> {
    const f = await this.factLine(tx, orderId, lineId);
    const made = f.actual_sheets ?? f.made_before;
    if (!made) return null;
    const { rows } = await tx.execute<{ n: number }>(sql`
      select coalesce(sum(sheets), 0)::int as n from sheet_batches where line_id = ${lineId} and source = 'surplus'`);
    const sheets = made - rows[0]!.n;
    if (sheets <= 0) return null;
    return this.surplusBatch(tx, ctx, orderId, f, sheets, source);
  }

  /** ГМ или владелец завершает отмену, когда резчик сдал листы и ввёл остатки рулонов (docs/26). */
  async finishCancel(ctx: AuthContext, id: string, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      if (!this.all(ctx)) throw Errors.forbidden();
      if (o.status === 'cancelled') throw orderConflict('Заказ уже отменён');
      if (o.status !== 'cancelling') throw orderConflict('Заказ не в отмене');
      const lines = await this.linesOf(tx, o.id);
      // Под замком групп: остаток рулона и сдача листов не проходят одновременно с завершением.
      await this.stock.lockGroups(tx, lines.map((l) => ({ productId: l.product_id, formatId: l.format_id })));
      const err = OrdersService.pendingError(await this.cutterPending(tx, o.id));
      if (err) throw err;
      const { rows } = await tx.execute<{ cancel_reason: string }>(sql`select cancel_reason from orders where id = ${o.id}`);
      await this.finishCancelLocked(tx, ctx, o, rows[0]!.cancel_reason, ip);
    });
  }

  /**
   * Резчик подтверждает каждый рулон позиции «целый рулон с резкой» при отмене или «Закрыть по факту» (docs/27):
   * remainderTenths = null — «не трогал» (рулон свободен с прежним весом), иначе остаток после резки.
   * Факт по позиции (листы и вес, или 0 с причиной) сдаётся раньше и повторно не вводится.
   * Время начала резки неизвестно и не придумывается: записывается только время и автор ввода остатка.
   */
  async reportRolls(
    ctx: AuthContext,
    id: string,
    lineId: string,
    input: Array<{ unitId: string; remainderTenths: number | null }>,
    reason: string | null,
    ip: string | null,
  ): Promise<{ usedKg: string }> {
    if (!UUID.test(id) || !UUID.test(lineId)) throw Errors.notFound();
    return this.db.transaction(async (tx) => {
      const { rows: or } = await tx.execute<{ id: string; status: OrderStatus; number: string; total: number }>(sql`
        select id, status, number, total from orders where id = ${id} for no key update`);
      const o = or[0];
      if (!o) throw Errors.notFound();
      if (o.status !== 'cancelling' && o.status !== 'closing') throw orderConflict('Рулоны подтверждаются только при отмене или «Закрыть по факту»');
      const { rows: ls } = await tx.execute<{
        id: string;
        state: string;
        product_id: string;
        format_id: string;
        reservation_id: string | null;
        fact_state: string | null;
        actual_kg: string | null;
        actual_sheets: number | null;
        roll_report_at: Date | null;
      }>(sql`
        select id, state, product_id, format_id, reservation_id, fact_state, actual_kg, actual_sheets, roll_report_at
          from order_lines where id = ${lineId} and order_id = ${id} and kind = 'rolls' and sheet_width_cm is not null`);
      const l = ls[0];
      if (!l || l.state !== 'open' || !l.reservation_id) throw Errors.notFound();
      if (l.roll_report_at) throw orderConflict('Рулоны этой позиции уже подтверждены');
      if (l.fact_state === 'none') throw Errors.badRequest('Сначала сдайте листы по позиции: количество и вес (если пригодных листов нет — 0 и причина)');
      await this.stock.lockGroups(tx, [{ productId: l.product_id, formatId: l.format_id }]);
      const units = await this.stock.lockReservedUnits(tx, l.reservation_id);
      const given = new Map(input.map((x) => [x.unitId, x.remainderTenths]));
      if (given.size !== input.length || given.size !== units.length || units.some((u) => !given.has(u.id))) {
        throw Errors.badRequest('Подтвердите каждый рулон позиции: «не трогал» или остаток');
      }
      const fields: Record<string, string> = {};
      const entries = units.map((u) => {
        const r = given.get(u.id)!;
        if (r !== null && (r < 0 || r >= u.current)) fields[`unit:${u.id}`] = 'remainder';
        return { ...u, remainder: r };
      });
      if (Object.keys(fields).length) {
        throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Остаток должен быть меньше веса рулона; если рулон не резали — отметьте «не трогал»', { fields });
      }
      const used = entries.reduce((s, e) => s + (e.remainder === null ? 0 : e.current - e.remainder), 0);
      const sheets = l.actual_sheets ?? 0;
      const sheetsTenths = l.actual_kg ? kgToTenths(l.actual_kg) : 0;
      // Согласованность: листы есть — значит, рулон резали; листы не тяжелее израсходованной бумаги (допуск ±2 кг, Л-5).
      if (sheets > 0 && used === 0) throw Errors.badRequest('Листы по позиции сданы — отметьте нарезанные рулоны и их остаток');
      if (sheetsTenths > used + SHEET_WEIGHT_TOLERANCE_KG * 10) {
        throw Errors.badRequest(`Вес сданных листов ${tenthsToKg(sheetsTenths)} кг больше расхода рулонов ${tenthsToKg(used)} кг более чем на ${SHEET_WEIGHT_TOLERANCE_KG} кг: проверьте остатки`);
      }
      // Бумага израсходована, а пригодных листов нет: нужна своя причина расхода (брак, отходы).
      // Причина «нет листов» из сдачи листов (например, «не резали») расход не объясняет.
      const wasted = sheets === 0 && used > 0;
      if (wasted && !reason) {
        throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Бумага израсходована, а пригодных листов нет: укажите причину расхода (брак, отходы)', { fields: { reason: 'required' } });
      }
      const { rows: fr } = await tx.execute<{ reason: string | null }>(sql`
        select reason from sheet_measurements where line_id = ${lineId} and kind = 'fact' order by id desc limit 1`);
      const why = `${o.status === 'cancelling' ? 'Отмена' : 'Закрытие по факту'} заказа ${o.number}`;
      const done = await this.stock.reportClientRolls(tx, ctx, l.reservation_id, lineId, entries, wasted ? `${why}; расход без пригодных листов: ${reason}` : why);
      await tx.execute(sql`update order_lines set roll_report_at = now(), roll_report_by = ${ctx.user.id} where id = ${lineId}`);
      await this.touch(tx, id, Number(o.total), o.status);
      const data = {
        line: lineId,
        units: done,
        usedKg: tenthsToKg(used),
        sheets,
        kg: l.actual_kg ? kg(l.actual_kg) : '0.0',
        factReason: sheets === 0 ? (fr[0]?.reason ?? null) : null,
        reason: wasted ? reason : null,
      };
      await this.event(tx, ctx, id, 'rolls_reported', data);
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.rolls_reported', objectType: 'order', objectId: id, newValues: data, ip });
      return { usedKg: tenthsToKg(used) };
    });
  }

  // ---------- Согласования ----------

  /** Решение главного менеджера по цене ниже порога (№57). */
  async decidePrice(ctx: AuthContext, id: string, approve: boolean, note: string | null, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      const { rows } = await tx.execute<{ id: string }>(sql`
        update order_requests set status = ${approve ? 'approved' : 'rejected'}, decided_at = now(), decided_by = ${ctx.user.id}, decision_note = ${note}
         where order_id = ${id} and kind = 'price' and status = 'pending' returning id`);
      if (!rows[0]) throw orderConflict('Запрос уже рассмотрен');
      const hasSheets = (await this.linesOf(tx, id)).some(needsCutRow);
      const status: OrderStatus = approve && !hasSheets && o.status === 'placed' ? 'ready' : o.status;
      await tx.execute(sql`
        update orders set approval = ${approve ? 'approved' : 'rejected'}, approval_note = ${note}, status = ${status},
               version = version + 1, updated_at = now() where id = ${id}`);
      await this.event(tx, ctx, id, 'approval_decided', { approve, note });
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.approval_decided', objectType: 'order', objectId: id, newValues: { approve }, reason: note ?? undefined, ip });
    });
  }

  /** Менеджер просит изменить или отменить заказ в цеху (Р-09). */
  async requestChange(ctx: AuthContext, id: string, reason: string, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      if (o.status !== 'in_workshop' && !(o.status === 'ready' && o.workshop_at)) throw Errors.badRequest('Запрос нужен только для заказа в цеху');
      try {
        await tx.execute(sql`insert into order_requests (order_id, kind, reason, requested_by) values (${id}, 'change', ${reason}, ${ctx.user.id})`);
      } catch {
        throw orderConflict('Запрос уже отправлен и ждёт решения');
      }
      await this.event(tx, ctx, id, 'change_requested', { reason });
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.change_requested', objectType: 'order', objectId: id, reason, ip });
    });
  }

  /**
   * Решение по запросу (Р-09, №137): «вернуть из цеха» — можно, только если резка не началась;
   * «отменить заказ»; «отклонить».
   */
  async decideChange(ctx: AuthContext, id: string, decision: 'return' | 'cancel' | 'reject', note: string | null, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      const { rows } = await tx.execute<{ id: string; reason: string }>(sql`
        select id, reason from order_requests where order_id = ${id} and kind = 'change' and status = 'pending' for update`);
      if (!rows[0]) throw orderConflict('Запрос уже рассмотрен');
      if (decision === 'return') await this.fromWorkshopLocked(tx, ctx, o, ip);
      if (decision === 'cancel') await this.cancelLocked(tx, ctx, o, note || rows[0].reason, ip);
      await tx.execute(sql`
        update order_requests set status = ${decision === 'reject' ? 'rejected' : 'approved'}, decided_at = now(), decided_by = ${ctx.user.id}, decision_note = ${note}
         where id = ${rows[0].id}`);
      await this.event(tx, ctx, id, 'change_decided', { decision, note });
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.change_decided', objectType: 'order', objectId: id, newValues: { decision }, reason: note ?? undefined, ip });
    });
  }

  // ---------- Цех ----------

  /** «Передан в цех» (раздел 7): срок резерва больше не действует (З6-6). */
  async toWorkshop(ctx: AuthContext, id: string, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      if (o.status !== 'placed') throw orderConflict('Заказ уже передан в цех или выдан');
      if (o.approval === 'pending' || o.approval === 'rejected') throw Errors.badRequest('Сначала нужно одобрение цены главным менеджером');
      const lines = await this.linesOf(tx, id);
      if (!lines.some(needsCutRow)) throw Errors.badRequest('В заказе нет листов на резку');
      // Срок резерва после передачи в цех не действует (З6-6) — для всех резервов заказа.
      await tx.execute(sql`update reservations set expires_at = null where order_id = ${id} and status = 'active'`);
      await tx.execute(sql`update orders set status = 'in_workshop', workshop_at = now(), version = version + 1, updated_at = now() where id = ${id}`);
      await this.event(tx, ctx, id, 'to_workshop');
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.to_workshop', objectType: 'order', objectId: id, ip });
    });
  }

  private async fromWorkshopLocked(tx: Tx, ctx: AuthContext, o: { id: string; status: OrderStatus; reserve_days: number }, ip: string | null) {
    if (o.status !== 'in_workshop') throw orderConflict('Заказ уже не в цеху');
    const { rows } = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from roll_cut_lines cl join order_lines l on l.id = cl.line_id where l.order_id = ${o.id}`);
    if (rows[0]!.n > 0) throw Errors.badRequest('Резка уже началась: заказ нельзя вернуть из цеха (№137)');
    const until = new Date(Date.now() + o.reserve_days * DAY);
    await tx.execute(sql`update reservations set expires_at = ${until} where order_id = ${o.id} and status = 'active'`);
    await tx.execute(sql`update orders set status = 'placed', workshop_at = null, version = version + 1, updated_at = now() where id = ${o.id}`);
    await this.event(tx, ctx, o.id, 'from_workshop', { reserveUntil: until.toISOString() });
    await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.from_workshop', objectType: 'order', objectId: o.id, ip });
  }

  /** Главный менеджер возвращает заказ из цеха, пока резка не началась. */
  async fromWorkshop(ctx: AuthContext, id: string, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      await this.fromWorkshopLocked(tx, ctx, o, ip);
    });
  }

  // ---------- Факт после резки (Л-5, Л-6, docs/17; ВР-9, ВР-10, docs/20) ----------

  /** Запись измерения или подтверждения в историю (ВР-10): только добавление. */
  private async measure(
    tx: Tx,
    ctx: AuthContext,
    orderId: string,
    lineId: string,
    m: { kind: 'fact' | 'recheck' | 'recut' | 'confirm'; sheets: number | null; actualTenths: number | null; raw: bigint | null; cutterId: string | null; reason: string | null },
  ) {
    const { rows: n } = await tx.execute<{ n: number }>(sql`select count(*)::int as n from sheet_measurements where line_id = ${lineId}`);
    const { rows: u } = await tx.execute<{ number: string }>(sql`
      select distinct su.number from roll_cut_lines cl join roll_cuts c on c.id = cl.cut_id join stock_units su on su.id = c.unit_id
       where cl.line_id = ${lineId} order by su.number`);
    const dev = m.actualTenths !== null && m.raw !== null ? weightDeviation(m.actualTenths, m.raw) : null;
    await tx.execute(sql`
      insert into sheet_measurements (order_id, line_id, kind, attempt, sheets, actual_kg, theoretical_kg, diff_kg, diff_percent, within, units, cutter_id, by_id, reason)
      values (${orderId}, ${lineId}, ${m.kind}, ${n[0]!.n + 1}, ${m.sheets}, ${m.actualTenths === null ? null : tenthsToKg(m.actualTenths)},
              ${m.raw === null ? null : rawKgText(m.raw)}, ${dev?.diffKg ?? null}, ${dev?.percent ?? null}, ${dev?.within ?? null},
              ${JSON.stringify(u.map((x) => x.number))}::jsonb, ${m.cutterId}, ${ctx.user.id}, ${m.reason})`);
    return dev;
  }

  /** Порог по количеству листов (Л-6), параметр настроек (У9-17). */
  async sheetCountTolerance(tx?: Tx): Promise<number> {
    return this.settings.sheetCountTolerance(tx);
  }

  private async factLine(tx: Tx, id: string, lineId: string): Promise<FactLine> {
    if (!UUID.test(lineId)) throw Errors.notFound();
    const { rows } = await tx.execute<FactLine & Record<string, unknown>>(sql`
      select l.id, l.kind, l.state, l.product_id, l.format_id, l.sheets, l.sheet_width_cm, l.sheet_length_cm, p.density_gsm,
             l.actual_kg, l.actual_sheets, l.billed_sheets, l.fact_state, l.price, l.sum, l.weighed_by,
             l.batch_sheets, l.made_before, l.made_before_kg, l.reservation_id
        from order_lines l join products p on p.id = l.product_id where l.id = ${lineId} and l.order_id = ${id}`);
    const l = rows[0];
    if (!l || (l.kind !== 'sheets' && !(l.kind === 'rolls' && l.sheet_width_cm)) || l.state !== 'open') throw Errors.notFound();
    return l;
  }

  /** Отмена после начала резки: сумма не пересчитывается, меняется только версия заказа (docs/26). */
  private async touch(tx: Tx, id: string, total: number, status: OrderStatus): Promise<{ total: number; status: OrderStatus }> {
    await tx.execute(sql`update orders set version = version + 1, updated_at = now() where id = ${id}`);
    return { total, status };
  }

  /** Пересчёт итога и статуса: «Готов к выдаче», когда все листы прошли проверку факта. */
  private async refreshTotal(tx: Tx, id: string, status: OrderStatus): Promise<{ total: number; status: OrderStatus }> {
    const { rows: t } = await tx.execute<{ total: number; waiting: number }>(sql`
      select coalesce(sum(sum), 0)::bigint as total,
             count(*) filter (where kind = 'sheets' and fact_state <> 'ok')::int as waiting
        from order_lines where order_id = ${id} and state in ('open', 'issued')`);
    const next: OrderStatus = status === 'in_workshop' && t[0]!.waiting === 0 ? 'ready' : status;
    await tx.execute(sql`update orders set total = ${Number(t[0]!.total)}, status = ${next}, version = version + 1, updated_at = now() where id = ${id}`);
    await this.finance.settleOrder(tx, null, id, 'Пересчёт суммы заказа');
    return { total: Number(t[0]!.total), status: next };
  }

  /**
   * Проверка количества (Л-6) после того, как вес в допуске или отклонение подтверждено:
   * в пределах порога — к оплате фактическое количество, вес и сумма пересчитываются сами;
   * сверх порога — согласование менеджера с клиентом.
   */
  private async settleCount(tx: Tx, l: FactLine, madeSheets: number): Promise<Settled> {
    const tolerance = await this.sheetCountTolerance(tx);
    const actualSheets = l.batch_sheets + madeSheets;
    if (!sheetCountWithin(actualSheets, l.sheets, tolerance)) {
      await tx.execute(sql`update order_lines set fact_state = 'count_agree' where id = ${l.id}`);
      return { state: 'count_agree', sum: Number(l.sum), billedSheets: l.billed_sheets };
    }
    return this.bill(tx, l, actualSheets);
  }

  /** Количество к оплате и сумма (ВР-2, ВР-11): расчётный вес принятого количества в целых кг × цена. */
  private async bill(tx: Tx, l: FactLine, billedSheets: number): Promise<Settled> {
    const raw = sheetsWeightRaw(String(Number(l.sheet_width_cm)), String(Number(l.sheet_length_cm)), l.density_gsm, billedSheets);
    const sum = sumSheets(raw, Number(l.price));
    await tx.execute(sql`
      update order_lines set fact_state = 'ok', billed_sheets = ${billedSheets}, billed_kg = ${payableSheetsKgText(raw)}, sum = ${sum} where id = ${l.id}`);
    return { state: 'ok', sum, billedSheets };
  }

  /**
   * Резчик вводит факт (Л-5): вес готовых листов и их количество. Вес сравнивается с весом к оплате
   * для этого количества (±2 кг). Вне допуска — повторная проверка резчиком, затем подтверждение
   * менеджера. Вес резчика — только сверка: сумма считается по количеству (Л-1, Л-6).
   */
  async reportFact(ctx: AuthContext, id: string, lineId: string, input: { actualTenths: number; actualSheets: number; reason?: string | null }, ip: string | null): Promise<FactResult> {
    if (!UUID.test(id)) throw Errors.notFound();
    return this.db.transaction(async (tx) => {
      const { rows: or } = await tx.execute<{ id: string; status: OrderStatus; total: number; number: string }>(sql`
        select id, status, total, number from orders where id = ${id} for no key update`);
      const o = or[0];
      if (!o) throw Errors.notFound();
      // Заказ отменяется (docs/26) или закрывается по факту (docs/27): резчик сдаёт фактически нарезанное.
      const cancelling = o.status === 'cancelling' || o.status === 'closing';
      if (o.status !== 'in_workshop' && o.status !== 'ready' && !cancelling) throw orderConflict('Заказ не в цеху');
      // 0 пригодных листов — только при остановке и с причиной (брак, отходы, «не резали»); бумага могла быть израсходована.
      const nothing = input.actualSheets === 0;
      if (nothing && !cancelling) throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Проверьте заполнение полей', { fields: { actualSheets: 'too_small' } });
      if ((nothing && input.actualTenths !== 0) || (!nothing && input.actualTenths === 0)) {
        throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Проверьте заполнение полей', { fields: { actualKg: 'custom' } });
      }
      if (nothing && !input.reason) throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Укажите причину: почему нет пригодных листов', { fields: { reason: 'required' } });
      const l = await this.factLine(tx, id, lineId);
      if (l.fact_state !== 'none' && l.fact_state !== 'weight_recheck') throw orderConflict('Факт по этой позиции уже введён');
      // Целый рулон с резкой (Л-2, ВР-6): факт только для сверки, оплата — 100 % исходного веса рулона.
      if (l.kind === 'rolls') return this.rollCutFact(tx, ctx, o, l, input, ip, cancelling);
      // Факт вводит резчик, который резал эту позицию.
      const { rows: mine } = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from roll_cut_lines cl join roll_cuts c on c.id = cl.cut_id where cl.line_id = ${lineId} and c.cutter_id = ${ctx.user.id}`);
      if (mine[0]!.n === 0) throw Errors.badRequest('Вы не брали рулон для этой позиции');
      await this.stock.lockGroups(tx, [{ productId: l.product_id, formatId: l.format_id }]);
      // Дорезка (решение 9): к изготовленному раньше добавляется новое; проверяется всё изготовленное резкой.
      const made = l.made_before + input.actualSheets;
      const madeTenths = kgToTenths(l.made_before_kg) + input.actualTenths;
      const raw = sheetsWeightRaw(String(Number(l.sheet_width_cm)), String(Number(l.sheet_length_cm)), l.density_gsm, made);
      const recheck = l.fact_state === 'weight_recheck';
      // Вес резчика — только контроль (ВР-2, ВР-9): каждое измерение — в истории, на сумму не влияет.
      const dev = (await this.measure(tx, ctx, id, lineId, { kind: recheck ? 'recheck' : l.made_before > 0 ? 'recut' : 'fact', sheets: made, actualTenths: madeTenths, raw, cutterId: ctx.user.id, reason: input.reason ?? null }))!;
      // «Ничего не нарезано» при отмене: только запись в истории измерений (в позиции факт остаётся пустым,
      // база не допускает нулевой факт), на склад идти нечему.
      if (made > 0) {
        await tx.execute(sql`
          update order_lines set actual_kg = ${tenthsToKg(madeTenths)}, actual_sheets = ${made},
                 weighed_at = now(), weighed_by = ${ctx.user.id} where id = ${lineId}`);
      } else {
        await tx.execute(sql`update order_lines set weighed_at = now(), weighed_by = ${ctx.user.id} where id = ${lineId}`);
      }
      let res: Settled;
      if (dev.within && cancelling) {
        // Отмена: клиента нет — количество не согласуется, сумма не пересчитывается; листы пойдут на склад.
        await tx.execute(sql`update order_lines set fact_state = 'ok' where id = ${lineId}`);
        res = { state: 'ok', sum: Number(l.sum), billedSheets: l.billed_sheets };
      } else if (dev.within) res = await this.settleCount(tx, l, made);
      else {
        const state = recheck ? 'weight_confirm' : 'weight_recheck';
        await tx.execute(sql`update order_lines set fact_state = ${state} where id = ${lineId}`);
        res = { state, sum: Number(l.sum), billedSheets: l.billed_sheets };
      }
      await this.stock.recomputeLineHolds(tx, ctx, [lineId]);
      const t = cancelling ? await this.touch(tx, id, Number(o.total), o.status) : await this.refreshTotal(tx, id, o.status);
      const data = {
        line: lineId,
        recheck,
        before: l.actual_kg === null ? null : { kg: kg(l.actual_kg), sheets: l.actual_sheets },
        kg: tenthsToKg(input.actualTenths),
        sheets: input.actualSheets,
        madeBefore: l.made_before || undefined,
        reason: input.reason ?? undefined,
        batchSheets: l.batch_sheets || undefined,
        ordered: l.sheets,
        billedKg: payableSheetsKgText(raw),
        exactKg: rawKgText(raw),
        diffKg: dev.diffKg,
        percent: dev.percent,
        state: res.state,
        sumBefore: Number(l.sum),
        sum: res.sum,
        totalBefore: Number(o.total),
        total: t.total,
      };
      await this.event(tx, ctx, id, 'fact', data);
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'order.fact_reported',
        objectType: 'order',
        objectId: id,
        oldValues: data.before ?? undefined,
        newValues: data,
        ip,
      });
      return { state: res.state as FactResult['state'], diffKg: dev.diffKg, percent: dev.percent, billedKg: payableSheetsKgText(raw) };
    });
  }

  /** Менеджер заказа подтверждает отклонение веса после повторной проверки резчиком (Л-5). */
  async confirmWeight(ctx: AuthContext, id: string, lineId: string, reason: string, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      this.requireFactRights(ctx);
      const l = await this.factLine(tx, id, lineId);
      if (l.fact_state !== 'weight_confirm') throw orderConflict('Подтверждение не требуется');
      await this.stock.lockGroups(tx, [{ productId: l.product_id, formatId: l.format_id }]);
      // Заказ отменяется (docs/26): отклонение подтверждается, количество с клиентом не согласуется.
      const cancelling = o.status === 'cancelling' || o.status === 'closing';
      if (cancelling) await tx.execute(sql`update order_lines set fact_state = 'ok' where id = ${l.id}`);
      const res: Settled = cancelling ? { state: 'ok', sum: Number(l.sum), billedSheets: l.billed_sheets } : await this.settleCount(tx, l, l.actual_sheets!);
      const t = cancelling ? await this.touch(tx, id, Number(o.total), o.status) : await this.refreshTotal(tx, id, o.status);
      const raw = sheetsWeightRaw(String(Number(l.sheet_width_cm)), String(Number(l.sheet_length_cm)), l.density_gsm, l.actual_sheets!);
      await this.measure(tx, ctx, id, lineId, { kind: 'confirm', sheets: l.actual_sheets, actualTenths: kgToTenths(l.actual_kg!), raw, cutterId: l.weighed_by, reason });
      await this.event(tx, ctx, id, 'weight_confirmed', { line: lineId, kg: kg(l.actual_kg), sheets: l.actual_sheets, reason, state: res.state, sum: res.sum, total: t.total });
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'order.weight_confirmed',
        objectType: 'order',
        objectId: id,
        newValues: { line: lineId, kg: kg(l.actual_kg), state: res.state },
        reason,
        ip,
      });
    });
  }

  /**
   * Согласование количества с клиентом (Л-6), когда отклонение больше порога:
   * actual — клиент принимает факт (пересчёт); ordered — клиент берёт заказанное, лишние листы
   * сами приходят на склад готовых листов отдельной партией (Л-7).
   */
  async agreeCount(ctx: AuthContext, id: string, lineId: string, accept: 'actual' | 'ordered' | 'recut', note: string, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      this.requireFactRights(ctx);
      const l = await this.factLine(tx, id, lineId);
      if (o.status === 'cancelling' || o.status === 'closing') throw orderConflict('Заказ отменяется или закрывается: количество с клиентом не согласуется');
      if (l.fact_state !== 'count_agree') throw orderConflict('Согласование не требуется');
      const actual = l.batch_sheets + l.actual_sheets!;
      if (accept === 'ordered' && actual <= l.sheets) throw Errors.badRequest('Изготовлено не больше заказанного: клиент может принять только факт');
      if (accept === 'recut' && actual >= l.sheets) throw Errors.badRequest('Дорезать можно только недостачу');
      await this.stock.lockGroups(tx, [{ productId: l.product_id, formatId: l.format_id }]);
      if (accept === 'recut') {
        await this.recut(tx, ctx, o, l, note, ip);
        return;
      }
      const res = await this.bill(tx, l, accept === 'actual' ? actual : l.sheets);
      const batch = accept === 'ordered' ? await this.surplusBatch(tx, ctx, o.id, l, actual - l.sheets) : null;
      const t = await this.refreshTotal(tx, id, o.status);
      await this.event(tx, ctx, id, 'count_agreed', {
        line: lineId,
        ordered: l.sheets,
        made: actual,
        accept,
        billed: res.billedSheets,
        surplus: batch ? actual - l.sheets : 0,
        batch,
        note,
        sum: res.sum,
        total: t.total,
      });
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'order.count_agreed',
        objectType: 'order',
        objectId: id,
        newValues: { line: lineId, accept, billed: res.billedSheets, batch },
        reason: note,
        ip,
      });
    });
  }

/**
   * Дорезка недостачи в том же заказе (решение 9): изготовленное запоминается, резерв бумаги снова держит
   * недостающую часть, позиция возвращается резчику. Сумма — по итогу после дорезки.
   */
  private async recut(tx: Tx, ctx: AuthContext, o: { id: string; status: OrderStatus }, l: FactLine, note: string, ip: string | null) {
    await tx.execute(sql`
      update order_lines set made_before = ${l.actual_sheets}, made_before_kg = ${l.actual_kg}, actual_kg = null, actual_sheets = null,
             fact_state = 'none', weighed_at = null where id = ${l.id}`);
    if (l.reservation_id) {
      await tx.execute(sql`update reservations set status = 'active', closed_at = null, closed_by = null where id = ${l.reservation_id} and status = 'done'`);
      await this.stock.recomputeLineHolds(tx, ctx, [l.id]);
    }
    await this.refreshTotal(tx, o.id, o.status);
    const missing = l.sheets - l.batch_sheets - l.actual_sheets!;
    await this.event(tx, ctx, o.id, 'count_agreed', { line: l.id, ordered: l.sheets, made: l.batch_sheets + l.actual_sheets!, accept: 'recut', missing, note });
    await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.count_agreed', objectType: 'order', objectId: o.id, newValues: { line: l.id, accept: 'recut', missing }, reason: note, ip });
  }

  /**
   * Факт резки целого рулона клиента (Л-2; ВР-6, docs/20): вес и количество листов — только контроль, сумма не меняется —
   * клиент платит за 100 % исходного веса рулона. Факт не означает, что каждый рулон израсходован (docs/27).
   * При отмене или закрытии (stopping) — 0 пригодных листов с причиной; сумма не пересчитывается.
   */
  private async rollCutFact(
    tx: Tx,
    ctx: AuthContext,
    o: { id: string; status: OrderStatus; total: number },
    l: FactLine,
    input: { actualTenths: number; actualSheets: number; reason?: string | null },
    ip: string | null,
    stopping = false,
  ): Promise<FactResult> {
    if (input.actualSheets > 0) {
      await tx.execute(sql`
        update order_lines set actual_kg = ${tenthsToKg(input.actualTenths)}, actual_sheets = ${input.actualSheets}, fact_state = 'ok',
               weighed_at = now(), weighed_by = ${ctx.user.id} where id = ${l.id}`);
    } else {
      // Нет пригодных листов: в позиции факт пустой (база не допускает нулевой факт), причина — в истории измерений.
      await tx.execute(sql`update order_lines set fact_state = 'ok', weighed_at = now(), weighed_by = ${ctx.user.id} where id = ${l.id}`);
    }
    const t = stopping ? await this.touch(tx, o.id, Number(o.total), o.status) : await this.refreshTotal(tx, o.id, o.status);
    // Целый рулон с резкой (ВР-6): факт — контроль; оплата — точный вес рулона × цена с резкой.
    const raw = sheetsWeightRaw(String(Number(l.sheet_width_cm)), String(Number(l.sheet_length_cm)), l.density_gsm, input.actualSheets);
    const dev = (await this.measure(tx, ctx, o.id, l.id, { kind: 'fact', sheets: input.actualSheets, actualTenths: input.actualTenths, raw, cutterId: ctx.user.id, reason: input.reason ?? null }))!;
    const data = { line: l.id, roll: true, kg: tenthsToKg(input.actualTenths), sheets: input.actualSheets, exactKg: rawKgText(raw), diffKg: dev.diffKg, percent: dev.percent, state: 'ok', totalBefore: Number(o.total), total: t.total, reason: input.reason ?? undefined };
    await this.event(tx, ctx, o.id, 'fact', data);
    await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.fact_reported', objectType: 'order', objectId: o.id, newValues: data, ip });
    return { state: 'ok', diffKg: dev.diffKg, percent: dev.percent, billedKg: tenthsToKg(input.actualTenths) };
  }

  /** Приход лишних листов партией (Л-7): без подтверждения кладовщика; одна партия на позицию. */
  private async surplusBatch(tx: Tx, ctx: AuthContext, orderId: string, l: FactLine, sheets: number, source: 'surplus' | 'closed' | 'cancelled' = 'surplus'): Promise<string> {
    const { rows: n } = await tx.execute<{ v: number }>(sql`
      insert into document_sequences (prefix, next_value) values ('G', 2)
      on conflict (prefix) do update set next_value = document_sequences.next_value + 1
      returning next_value - 1 as v`);
    const number = `G-${String(n[0]!.v).padStart(6, '0')}`;
    const { rows } = await tx.execute<{ id: string }>(sql`
      insert into sheet_batches (number, product_id, format_id, sheet_width_cm, sheet_length_cm, density_gsm, sheets, order_id, line_id, cutter_id, created_by, source)
      values (${number}, ${l.product_id}, ${l.format_id}, ${l.sheet_width_cm}, ${l.sheet_length_cm}, ${l.density_gsm}, ${sheets}, ${orderId}, ${l.id}, ${l.weighed_by}, ${ctx.user.id}, ${source})
      returning id`);
    await tx.execute(sql`insert into sheet_batch_moves (batch_id, type, sheets, by_id) values (${rows[0]!.id}, 'receipt', ${sheets}, ${ctx.user.id})`);
    await this.audit.write(tx, {
      actorId: ctx.user.id,
      action: 'stock.sheet_batch_received',
      objectType: 'sheet_batch',
      objectId: rows[0]!.id,
      newValues: { number, sheets, order: orderId },
      ip: null,
    });
    return number;
  }

  private requireFactRights(ctx: AuthContext) {
    if (!hasPermission(ctx.user, 'sheets_weight.all') && !hasPermission(ctx.user, 'sheets_weight.own')) throw Errors.forbidden();
  }

  /** Партии готовых листов на складе (Л-7). */
  async sheetBatches(ctx: AuthContext, f: { productId?: string; widthCm?: string; lengthCm?: string } = {}): Promise<SheetBatchView[]> {
    const args: unknown[] = [];
    let where = '';
    if (f.productId && UUID.test(f.productId) && f.widthCm && f.lengthCm) {
      args.push(f.productId, f.widthCm, f.lengthCm);
      where = ` and b.product_id = $1 and ((b.sheet_width_cm = $2::numeric and b.sheet_length_cm = $3::numeric) or (b.sheet_width_cm = $3::numeric and b.sheet_length_cm = $2::numeric))`;
    }
    const { rows } = await this.pool.query(
      `select b.id, b.product_id, b.number, b.sheets, b.sheet_width_cm, b.sheet_length_cm, b.density_gsm, b.created_at, b.weight_kg, o.number as order_number,
              m.name as m_name, t.name as t_name, u.full_name as cutter
         from sheet_batches b join products p on p.id = b.product_id join manufacturers m on m.id = p.manufacturer_id
         join material_types t on t.id = p.type_id join orders o on o.id = b.order_id left join users u on u.id = b.cutter_id
        where b.status = 'available'${where} order by b.created_at limit 500`,
      args,
    );
    return rows.map((r) => ({
      id: r.id,
      productId: r.product_id,
      widthCm: String(Number(r.sheet_width_cm)),
      lengthCm: String(Number(r.sheet_length_cm)),
      number: r.number,
      label: label({ m_name: r.m_name, t_name: r.t_name, density_gsm: r.density_gsm }, ctx.user.locale),
      size: `${Number(r.sheet_width_cm)}×${Number(r.sheet_length_cm)} ${UNITS[ctx.user.locale].cm}`,
      sheets: r.sheets,
      orderNumber: r.order_number,
      cutter: r.cutter,
      createdAt: r.created_at.toISOString(),
      exactKg: rawKgText(sheetsWeightRaw(String(Number(r.sheet_width_cm)), String(Number(r.sheet_length_cm)), r.density_gsm, r.sheets)),
      payableKg: payableSheetsKgText(sheetsWeightRaw(String(Number(r.sheet_width_cm)), String(Number(r.sheet_length_cm)), r.density_gsm, r.sheets)),
      weightKg: r.weight_kg === null ? null : Number(r.weight_kg).toFixed(1),
    }));
  }

  /** Продление срока резерва главным менеджером (З6-1, С5-4). */
  async extend(ctx: AuthContext, id: string, days: number, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      const { rows: dated } = await tx.execute<{ n: number }>(sql`select count(*)::int as n from reservations where order_id = ${id} and status = 'active' and expires_at is not null`);
      if (!ACTIVE.includes(o.status) || o.status === 'in_workshop' || dated[0]!.n === 0) throw Errors.badRequest('У заказа нет резерва со сроком');
      const until = new Date(Date.now() + days * DAY);
      await tx.execute(sql`update reservations set expires_at = ${until} where order_id = ${id} and status = 'active' and expires_at is not null`);
      await this.event(tx, ctx, id, 'extended', { until: until.toISOString() });
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.extended', objectType: 'order', objectId: id, newValues: { until: until.toISOString() }, ip });
    });
  }

  // ---------- Продажа в долг (Ф8-2…Ф8-4, R-146, R-147, №53) ----------

  /** Менеджер отмечает «В долг»: в пределах лимита и без просрочки — сразу, иначе запрос главному менеджеру. */
  async requestCredit(ctx: AuthContext, id: string, ip: string | null): Promise<{ credit: 'approved' | 'requested' }> {
    return this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      if (!['placed', 'in_workshop', 'ready', 'partially_issued'].includes(o.status)) throw orderConflict('Заказ выдан или отменён');
      const { rows: c } = await tx.execute<{ credit: string }>(sql`select credit from orders where id = ${id}`);
      if (c[0]!.credit === 'approved' || c[0]!.credit === 'requested') throw orderConflict('Долг по заказу уже разрешён или ждёт решения');
      const fit = await this.finance.creditFits(tx, id);
      if (fit.fits) {
        await tx.execute(sql`update orders set credit = 'approved', credit_days = ${fit.days}, credit_by = null, version = version + 1, updated_at = now() where id = ${id}`);
      } else {
        await tx.execute(sql`update orders set credit = 'requested', version = version + 1, updated_at = now() where id = ${id}`);
        await tx.execute(sql`insert into order_requests (order_id, kind, requested_by) values (${id}, 'credit', ${ctx.user.id})`);
      }
      const credit = fit.fits ? 'approved' : 'requested';
      await this.event(tx, ctx, id, 'credit', { credit, used: fit.used, limit: fit.limit, overdue: fit.overdue, days: fit.fits ? fit.days : null });
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.credit_requested', objectType: 'order', objectId: id, newValues: { credit, used: fit.used, limit: fit.limit }, ip });
      return { credit };
    });
  }

  /** Решение главного менеджера: разрешить долг со сроком в днях или отказать (R-146). */
  async decideCredit(ctx: AuthContext, id: string, approve: boolean, days: number | null, note: string | null, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.lockOrder(tx, ctx, id);
      const { rows } = await tx.execute<{ id: string }>(sql`
        update order_requests set status = ${approve ? 'approved' : 'rejected'}, decided_at = now(), decided_by = ${ctx.user.id}, decision_note = ${note}
         where order_id = ${id} and kind = 'credit' and status = 'pending' returning id`);
      if (!rows[0]) throw orderConflict('Запрос уже рассмотрен');
      await tx.execute(sql`
        update orders set credit = ${approve ? 'approved' : 'rejected'}, credit_days = ${approve ? days : null}, credit_by = ${approve ? ctx.user.id : null},
               version = version + 1, updated_at = now() where id = ${id}`);
      await this.event(tx, ctx, id, 'credit_decided', { approve, days, note });
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.credit_decided', objectType: 'order', objectId: id, newValues: { approve, days }, reason: note ?? undefined, ip });
    });
  }

  // ---------- Выдача (склад) ----------

  private async lockOrderForWarehouse(tx: Tx, id: string) {
    if (!UUID.test(id)) throw Errors.notFound();
    const { rows } = await tx.execute<{ id: string; number: string; status: OrderStatus; approval: ApprovalState; total: number }>(sql`
      select id, number, status, approval, total from orders where id = ${id} for no key update`);
    if (!rows[0]) throw Errors.notFound();
    return rows[0];
  }

  /**
   * Замена рулона при выдаче (З6-5): на другой свободный того же формата. Сумма — по весу нового рулона.
   */
  async swapUnit(ctx: AuthContext, id: string, lineId: string, fromUnit: string, toUnit: string, ip: string | null): Promise<void> {
    if (![lineId, fromUnit, toUnit].every((x) => UUID.test(x))) throw Errors.notFound();
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrderForWarehouse(tx, id);
      if (o.status !== 'ready' && o.status !== 'partially_issued') throw orderConflict('Заказ не готов к выдаче');
      const { rows } = await tx.execute<{ id: string; kind: string; state: string; product_id: string; format_id: string; reservation_id: string; price: number; sum: number }>(sql`
        select id, kind, state, product_id, format_id, reservation_id, price, sum from order_lines where id = ${lineId} and order_id = ${id}`);
      const l = rows[0];
      if (!l || l.kind === 'sheets' || l.state !== 'open') throw Errors.notFound();
      // После оформления накладной рулон меняют только через «Вернуть менеджеру» (У9-19).
      await this.noActiveWaybill(tx, id, lineId);
      await this.stock.lockGroups(tx, [{ productId: l.product_id, formatId: l.format_id }]);
      const { rows: units } = await tx.execute<{ id: string; number: string; state: string; reservation_id: string | null; current: string; product_id: string; format_id: string }>(sql`
        select id, number, state, reservation_id, current_weight_kg as current, product_id, format_id from stock_units
         where id in (${fromUnit}::uuid, ${toUnit}::uuid) order by number for update`);
      const from = units.find((u) => u.id === fromUnit);
      const to = units.find((u) => u.id === toUnit);
      if (!from || from.reservation_id !== l.reservation_id) throw orderConflict('Этот рулон не в резерве заказа');
      if (!to || to.product_id !== l.product_id || to.format_id !== l.format_id) throw Errors.badRequest('Рулон для замены — того же товара и формата');
      if (to.state !== 'free') throw orderConflict(`Рулон ${to.number} уже занят`);
      // Целый рулон продаётся, только если остаток группы покрывает резервы под листы (раздел 4.2).
      const { rows: tt } = await tx.execute<{ free: string; cutting: string; reserved: string }>(sql`
        select coalesce((select sum(current_weight_kg) from stock_units where product_id = ${l.product_id} and format_id = ${l.format_id} and state = 'free'), 0) as free,
               coalesce((select sum(current_weight_kg) from stock_units where product_id = ${l.product_id} and format_id = ${l.format_id} and state = 'cutting'), 0) as cutting,
               coalesce((select sum(weight_kg) from reservations where product_id = ${l.product_id} and format_id = ${l.format_id} and kind = 'weight' and status = 'active'), 0) as reserved`);
      const free = kgToTenths(tt[0]!.free) + kgToTenths(from.current) - kgToTenths(to.current);
      if (free + kgToTenths(tt[0]!.cutting) < kgToTenths(tt[0]!.reserved) && kgToTenths(to.current) > kgToTenths(from.current)) {
        throw notEnough(tenthsToKg(Math.max(kgToTenths(tt[0]!.free) + kgToTenths(tt[0]!.cutting) - kgToTenths(tt[0]!.reserved), 0)));
      }
      await tx.execute(sql`update stock_units set state = 'free', reservation_id = null, updated_at = now() where id = ${fromUnit}`);
      await tx.execute(sql`update stock_units set state = 'reserved', reservation_id = ${l.reservation_id}, updated_at = now() where id = ${toUnit}`);
      const { rows: w } = await tx.execute<{ kg: string; n: number }>(sql`
        select coalesce(sum(current_weight_kg), 0) as kg, count(*)::int as n from stock_units where reservation_id = ${l.reservation_id}`);
      const sum = l.kind === 'packs' ? sumByCount(w[0]!.n, Number(l.price)) : sumByWeight(kg(w[0]!.kg)!, Number(l.price));
      await tx.execute(sql`update order_lines set sum = ${sum} where id = ${lineId}`);
      const { rows: t } = await tx.execute<{ total: number }>(sql`select coalesce(sum(sum), 0)::bigint as total from order_lines where order_id = ${id} and state in ('open', 'issued')`);
      await tx.execute(sql`update orders set total = ${Number(t[0]!.total)}, version = version + 1, updated_at = now() where id = ${id}`);
      await this.event(tx, ctx, id, 'unit_swapped', { from: from.number, fromKg: kg(from.current), to: to.number, toKg: kg(to.current), sumBefore: Number(l.sum), sum });
      await this.finance.settleOrder(tx, ctx.user.id, id, 'Замена рулона');
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.unit_swapped', objectType: 'order', objectId: id, oldValues: { unit: from.number }, newValues: { unit: to.number, sum }, ip });
    });
  }

  /**
   * Выдача позиций заказа по накладной (Р-06, У9-5): вызывается только из «Выдано» склада внутри
   * транзакции накладной; оплата и лимит уже проверены. Рулоны и пачки списываются со склада; листы
   * уже списаны с рулонов при резке. Повторная выдача невозможна (T-34).
   * Полная выдача сразу закрывает заказ независимо от оплаты (У9-8).
   */
  async issueInTx(tx: Tx, ctx: AuthContext, id: string, lineIds: string[], waybill: string): Promise<{ closed: boolean }> {
    const o = await this.lockOrderForWarehouse(tx, id);
    if (o.status !== 'ready' && o.status !== 'partially_issued') throw orderConflict(`Заказ ${o.number} не готов к выдаче или уже выдан`);
    if (o.approval === 'pending' || o.approval === 'rejected') throw Errors.badRequest(`Цена заказа ${o.number} не одобрена`);
    const lines = await this.linesOf(tx, id);
    const pick = lines.filter((l) => lineIds.includes(l.id));
    if (pick.length !== new Set(lineIds).size) throw orderConflict('Позиции накладной изменились');
    if (pick.some((l) => l.state !== 'open')) throw orderConflict('Позиция уже выдана');
    if (pick.some((l) => (l.kind === 'sheets' || l.sheet_width_cm) && l.fact_state !== 'ok')) throw Errors.badRequest('Сначала резчик вводит вес и количество листов, отклонения согласуются');
    // Смешанный заказ (готовые листы + резка) выдаётся только целиком (решение 10, У9-18).
    if (lines.some((l) => l.batch_sheets > 0) && (o.status !== 'ready' || lines.some((l) => l.state === 'open' && !lineIds.includes(l.id)))) {
      throw Errors.badRequest(`Заказ ${o.number} с готовыми листами со склада выдаётся только целиком`);
    }
    await this.stock.lockGroups(tx, pick.map((l) => ({ productId: l.product_id, formatId: l.format_id })));
    const issued: Array<Record<string, unknown>> = [];
    for (const l of pick) {
      if (l.kind !== 'sheets') {
        const r = await this.stock.issueIn(tx, ctx, l.reservation_id);
        issued.push({ line: l.id, units: r.units, kg: r.kg });
      } else {
        issued.push({ line: l.id, kg: kg(l.actual_kg) });
      }
      await tx.execute(sql`update order_lines set state = 'issued', issued_at = now(), issued_by = ${ctx.user.id} where id = ${l.id}`);
      const { rows: sold } = await tx.execute<{ id: string; sheets: number }>(sql`
        update sheet_batches set status = 'sold' where reserved_line_id = ${l.id} and status = 'reserved' returning id, sheets`);
      for (const b of sold) await tx.execute(sql`insert into sheet_batch_moves (batch_id, type, sheets, by_id) values (${b.id}, 'issue', ${b.sheets}, ${ctx.user.id})`);
    }
    await this.finance.afterIssue(tx, id);
    const left = lines.filter((l) => l.state === 'open' && !lineIds.includes(l.id)).length;
    await this.event(tx, ctx, id, 'issued', { lines: issued, complete: left === 0, waybill });
    await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.issued', objectType: 'order', objectId: id, newValues: { number: o.number, lines: issued.length, complete: left === 0, waybill } });
    if (left === 0) {
      await tx.execute(sql`update orders set status = 'closed', closed_at = now(), closed_by = ${ctx.user.id}, version = version + 1, updated_at = now() where id = ${id}`);
      await this.event(tx, ctx, id, 'closed', { waybill });
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.closed', objectType: 'order', objectId: id, newValues: { number: o.number, waybill } });
    } else {
      await tx.execute(sql`update orders set status = 'partially_issued', version = version + 1, updated_at = now() where id = ${id}`);
    }
    return { closed: left === 0 };
  }

  /** Позиции заказа в действующей (неподтверждённой) накладной: менять их нельзя (У9-19). */
  async activeWaybillLines(tx: Tx | null, orderId: string): Promise<Array<{ line_id: string; number: string }>> {
    const q = sql`
      select wl.line_id, w.number from waybill_lines wl join waybills w on w.id = wl.waybill_id
       where wl.order_id = ${orderId} and wl.active and w.status in ('draft', 'returned')`;
    const { rows } = tx ? await tx.execute<{ line_id: string; number: string }>(q) : await this.db.execute<{ line_id: string; number: string }>(q);
    return rows;
  }

  private async noActiveWaybill(tx: Tx, orderId: string, lineId?: string) {
    const rows = await this.activeWaybillLines(tx, orderId);
    const hit = lineId ? rows.find((r) => r.line_id === lineId) : rows[0];
    if (hit) throw orderConflict(`Позиция уже в накладной ${hit.number}. Сначала менеджер отменяет черновик накладной`);
  }

  /** ГМ отмечает проверку заказа, оставшегося по прежнему правилу +0,75 % (ВР-16). Сумма не меняется. */
  async reviewPricing(ctx: AuthContext, id: string, note: string, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      const { rows } = await tx.execute<{ pricing_rule: string; pricing_reviewed_at: Date | null }>(sql`select pricing_rule, pricing_reviewed_at from orders where id = ${id}`);
      if (rows[0]!.pricing_rule !== 'v1' || rows[0]!.pricing_reviewed_at) throw orderConflict('Проверка не требуется');
      await tx.execute(sql`update orders set pricing_reviewed_at = now(), pricing_reviewed_by = ${ctx.user.id}, pricing_review_note = ${note} where id = ${id}`);
      await this.event(tx, ctx, id, 'pricing_reviewed', { note });
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.pricing_reviewed', objectType: 'order', objectId: id, newValues: { number: o.number }, reason: note, ip });
    });
  }

  /** Фактический вес готовой партии — только контроль (ВР-12): на оплату не влияет. */
  async weighBatch(ctx: AuthContext, id: string, weightTenths: number, ip: string | null): Promise<void> {
    if (!UUID.test(id)) throw Errors.notFound();
    await this.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ number: string; weight_kg: string | null }>(sql`select number, weight_kg from sheet_batches where id = ${id} for update`);
      if (!rows[0]) throw Errors.notFound();
      await tx.execute(sql`update sheet_batches set weight_kg = ${tenthsToKg(weightTenths)}, weighed_by = ${ctx.user.id}, weighed_at = now() where id = ${id}`);
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'stock.sheet_batch_weighed', objectType: 'sheet_batch', objectId: id, oldValues: { weightKg: rows[0].weight_kg }, newValues: { number: rows[0].number, weightKg: tenthsToKg(weightTenths) }, ip });
    });
  }

  // ---------- «Закрыть по факту» (№74–75, R-052, R-053, У9-22, У9-26) ----------

  /**
   * Менеджер закрывает частично выданный заказ по факту сам, если заказ не передавался в цех и не
   * возникает переплаты; иначе — запрос главному менеджеру. ГМ и владелец закрывают сразу.
   */
  async closeByFact(ctx: AuthContext, id: string, reason: string, ip: string | null): Promise<{ state: 'closed' | 'requested' | 'closing' }> {
    return this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      const plan = await this.closePlan(tx, o);
      if (plan.needsApproval && !this.approvesPrices(ctx)) {
        const { rows: dup } = await tx.execute(sql`select 1 from order_requests where order_id = ${id} and kind = 'close' and status = 'pending'`);
        if (dup.length) throw orderConflict('Запрос уже отправлен и ждёт решения');
        await tx.execute(sql`insert into order_requests (order_id, kind, reason, requested_by) values (${id}, 'close', ${reason}, ${ctx.user.id})`);
        await this.event(tx, ctx, id, 'close_requested', { reason, workshop: plan.workshop, overpaid: plan.overpaid });
        await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.close_requested', objectType: 'order', objectId: id, reason, ip });
        return { state: 'requested' as const };
      }
      const state = await this.closeOrPrepare(tx, ctx, o, reason, ip);
      await tx.execute(sql`update order_requests set status = 'withdrawn', decided_at = now() where order_id = ${id} and kind = 'close' and status = 'pending'`);
      return { state };
    });
  }

  async decideClose(ctx: AuthContext, id: string, approve: boolean, note: string | null, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      const { rows } = await tx.execute<{ id: string; reason: string }>(sql`
        select id, reason from order_requests where order_id = ${id} and kind = 'close' and status = 'pending' for update`);
      if (!rows[0]) throw orderConflict('Запрос уже рассмотрен');
      if (approve) {
        await this.closePlan(tx, o);
        await this.closeOrPrepare(tx, ctx, o, rows[0].reason, ip);
      }
      await tx.execute(sql`
        update order_requests set status = ${approve ? 'approved' : 'rejected'}, decided_at = now(), decided_by = ${ctx.user.id}, decision_note = ${note}
         where id = ${rows[0].id}`);
      await this.event(tx, ctx, id, 'close_decided', { approve, note });
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.close_decided', objectType: 'order', objectId: id, newValues: { approve }, reason: note ?? undefined, ip });
    });
  }

  /**
   * «Закрыть по факту» (У9-22, У9-26): если по невыданным позициям резчик должен сдать сведения (листы, остатки «листов»,
   * каждый рулон клиента с резкой), заказ переходит в «Закрывается» (docs/27): выдача, накладная, счёт, резка и изменения
   * закрыты, резчик получает задание; ГМ или владелец завершает закрытие после ответа. Иначе — закрытие сразу, как раньше.
   */
  private async closeOrPrepare(
    tx: Tx,
    ctx: AuthContext,
    o: { id: string; number: string; total: number; status: OrderStatus; workshop_at: Date | null },
    reason: string,
    ip: string | null,
  ): Promise<'closed' | 'closing'> {
    const lines = await this.linesOf(tx, o.id);
    await this.stock.lockGroups(tx, lines.map((l) => ({ productId: l.product_id, formatId: l.format_id })));
    const pending = await this.cutterPending(tx, o.id);
    if (OrdersService.ready(pending)) {
      await this.closeLocked(tx, ctx, o, reason, ip);
      return 'closed';
    }
    const started = await this.cutStarted(tx, o.id);
    await tx.execute(sql`update order_requests set status = 'withdrawn', decided_at = now() where order_id = ${o.id} and kind <> 'close' and status = 'pending'`);
    await tx.execute(sql`update orders set status = 'closing', close_reason = ${reason}, version = version + 1, updated_at = now() where id = ${o.id}`);
    await this.holdStarted(tx, ctx, lines.filter((l) => l.state === 'open'), started, `Закрыт по факту ${o.number}`);
    await this.event(tx, ctx, o.id, 'close_started', {
      reason,
      awaitingFact: pending.awaitingFact.length,
      openRolls: pending.openRolls,
      awaitingRolls: pending.awaitingRolls.length,
    });
    await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.close_started', objectType: 'order', objectId: o.id, newValues: { number: o.number, ...pending }, reason, ip });
    return 'closing';
  }

  /** ГМ или владелец завершает «Закрыть по факту» после ответа резчика (docs/27). */
  async finishClose(ctx: AuthContext, id: string, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const o = await this.lockOrder(tx, ctx, id);
      if (!this.all(ctx)) throw Errors.forbidden();
      if (o.status === 'closed') throw orderConflict('Заказ уже закрыт');
      if (o.status !== 'closing') throw orderConflict('Заказ не закрывается');
      const lines = await this.linesOf(tx, o.id);
      await this.stock.lockGroups(tx, lines.map((l) => ({ productId: l.product_id, formatId: l.format_id })));
      const err = OrdersService.pendingError(await this.cutterPending(tx, o.id));
      if (err) throw err;
      const { rows } = await tx.execute<{ close_reason: string }>(sql`select close_reason from orders where id = ${o.id}`);
      await this.closeLocked(tx, ctx, o, rows[0]!.close_reason, ip);
    });
  }

  /** Можно ли закрыть по факту и нужно ли решение главного менеджера (У9-26). */
  private async closePlan(tx: Tx, o: { id: string; status: OrderStatus; workshop_at: Date | null }) {
    if (o.status !== 'partially_issued') throw Errors.badRequest('«Закрыть по факту» — только для частично выданного заказа');
    const lines = await this.linesOf(tx, o.id);
    if (lines.some((l) => l.batch_sheets > 0)) throw Errors.badRequest('Заказ с готовыми листами со склада выдаётся только целиком');
    await this.noActiveWaybill(tx, o.id);
    const issued = lines.filter((l) => l.state === 'issued').reduce((s, l) => s + Number(l.sum), 0);
    const { rows } = await tx.execute<{ paid: string }>(sql`select coalesce(sum(amount), 0)::bigint as paid from payment_allocations where order_id = ${o.id}`);
    const overpaid = Number(rows[0]!.paid) > issued;
    const workshop = Boolean(o.workshop_at);
    return { needsApproval: workshop || overpaid, workshop, overpaid };
  }

  /**
   * Закрытие по факту: невыданные позиции отменяются, резерв снимается, сумма — по выданному;
   * нарезанные невыданные листы — партией на склад готовых листов (Л-7); переплата — по Ф8-10.
   */
  private async closeLocked(tx: Tx, ctx: AuthContext, o: { id: string; number: string; total: number }, reason: string, ip: string | null) {
    const lines = (await this.linesOf(tx, o.id)).filter((l) => l.state === 'open');
    await this.stock.lockGroups(tx, lines.map((l) => ({ productId: l.product_id, formatId: l.format_id })));
    const stocked: string[] = [];
    for (const l of lines) {
      // Листы уже нарезаны: они не исчезают, а приходят на склад готовых листов (Л-7).
      // Излишки, уже принятые партией при согласовании количества, второй раз не учитываются (docs/26).
      // Целый рулон с резкой: листы — только если резчик подтвердил рулоны (docs/27); рулоны уже учтены им,
      // поэтому одна и та же бумага не остаётся и рулоном, и листами.
      if (l.kind === 'sheets' || l.roll_report_at) {
        const batch = await this.stockMade(tx, ctx, o.id, l.id, 'closed');
        if (batch) stocked.push(batch);
      }
      await tx.execute(sql`update order_lines set state = 'cancelled' where id = ${l.id}`);
      await this.releaseBatches(tx, ctx, l.id);
      if (!l.reservation_id) continue;
      if (l.kind === 'sheets') {
        await tx.execute(sql`update reservations set close_reason = ${`Закрыт по факту ${o.number}`} where id = ${l.reservation_id}`);
        await this.stock.recomputeLineHolds(tx, ctx, [l.id]);
      } else {
        await this.stock.releaseIn(tx, ctx, l.reservation_id, `Закрыт по факту ${o.number}`);
      }
    }
    const { rows: t } = await tx.execute<{ total: number }>(sql`select coalesce(sum(sum), 0)::bigint as total from order_lines where order_id = ${o.id} and state = 'issued'`);
    const total = Number(t[0]!.total);
    await tx.execute(sql`
      update orders set status = 'closed', total = ${total}, closed_at = now(), closed_by = ${ctx.user.id}, close_reason = ${reason},
             version = version + 1, updated_at = now() where id = ${o.id}`);
    await tx.execute(sql`update order_requests set status = 'withdrawn', decided_at = now() where order_id = ${o.id} and kind <> 'close' and status = 'pending'`);
    await this.event(tx, ctx, o.id, 'closed', { byFact: true, reason, totalBefore: Number(o.total), total, stocked });
    // Переплата возвращается на счёт клиента и гасит самые старые долги или остаётся авансом (Ф8-10).
    await this.finance.settleOrder(tx, ctx.user.id, o.id, `Закрыт по факту ${o.number}`);
    await this.audit.write(tx, { actorId: ctx.user.id, action: 'order.closed', objectType: 'order', objectId: o.id, oldValues: { total: Number(o.total) }, newValues: { number: o.number, total, byFact: true, stocked }, reason, ip });
  }

  // ---------- Чтение ----------

  private visibleWhere(ctx: AuthContext, from = 1): { where: string; args: unknown[] } {
    if (this.all(ctx)) return { where: 'true', args: [] };
    return { where: `(o.manager_id = $${from} or c.responsible_manager_id = $${from})`, args: [ctx.user.id] };
  }

  async list(ctx: AuthContext, q: { tab: 'active' | 'ready' | 'done' | 'cancelled' | 'all'; search: string | null; clientId: string | null }): Promise<OrderRow[]> {
    const v = this.visibleWhere(ctx);
    const args = [...v.args];
    const statuses: Record<typeof q.tab, OrderStatus[]> = {
      active: ['placed', 'in_workshop', 'ready', 'partially_issued', 'closing', 'cancelling'],
      ready: ['ready', 'partially_issued'],
      done: ['issued', 'closed'],
      cancelled: ['cancelled'],
      all: ['placed', 'in_workshop', 'ready', 'partially_issued', 'issued', 'closed', 'closing', 'cancelling', 'cancelled'],
    };
    args.push(statuses[q.tab]);
    args.push(UNITS[ctx.user.locale].gsm);
    let extra = '';
    if (q.search) {
      args.push(`%${q.search.trim().toLowerCase().replace(/[\\%_]/g, '')}%`);
      extra += ` and (lower(o.number) like $${args.length} or c.name_norm like $${args.length} or lower(c.name) like $${args.length})`;
    }
    if (q.clientId && UUID.test(q.clientId)) {
      args.push(q.clientId);
      extra += ` and o.client_id = $${args.length}`;
    }
    const { rows } = await this.pool.query(
      `select o.id, o.number, o.status, o.approval, o.urgent, o.total, o.created_at, c.name as client, m.full_name as manager,
              (select min(r.expires_at) from reservations r where r.order_id = o.id and r.status = 'active') as until,
              (select string_agg(distinct t.name || coalesce(' ' || p.density_gsm || ' ' || $${v.args.length + 2}, ''), ', ')
                 from order_lines l join products p on p.id = l.product_id join material_types t on t.id = p.type_id
                where l.order_id = o.id and l.state in ('open', 'issued', 'cancelled')) as items
         from orders o join clients c on c.id = o.client_id left join users m on m.id = o.manager_id
        where ${v.where} and o.status = any($${v.args.length + 1}::text[]) ${extra}
        order by o.urgent desc, o.created_at desc limit 200`,
      args,
    );
    const short = await this.shortageByLine();
    const { rows: lineOrders } = await this.pool.query<{ id: string; order_id: string }>(
      `select id, order_id from order_lines where order_id = any($1::uuid[])`,
      [rows.map((r) => r.id)],
    );
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      clientName: r.client,
      managerName: r.manager,
      status: r.status,
      approval: r.approval,
      urgent: r.urgent,
      total: Number(r.total),
      items: r.items ?? '',
      createdAt: r.created_at.toISOString(),
      reserveUntil: r.until?.toISOString() ?? null,
      reserveExpired: r.until !== null && r.until.getTime() < Date.now(),
      shortage: lineOrders.some((l) => l.order_id === r.id && short.has(l.id)),
    }));
  }

  /**
   * Нехватка бумаги по группам (З6-4): свободные + в резке − резервы под листы < 0.
   * Бумага распределяется по заказам в порядке оформления; нехватка — у последних.
   */
  private async shortageByLine(): Promise<Map<string, number>> {
    const { rows } = await this.pool.query<{ product_id: string; format_id: string; stock: string; line_id: string | null; hold: string }>(
      `with g as (
         select product_id, format_id, sum(weight_kg) as held from reservations
          where kind = 'weight' and status = 'active' group by product_id, format_id),
       s as (
         select g.product_id, g.format_id, g.held,
                coalesce((select sum(current_weight_kg) from stock_units u where u.product_id = g.product_id and u.format_id = g.format_id
                           and u.state in ('free', 'cutting')), 0) as stock
           from g)
       select s.product_id, s.format_id, s.stock, l.id as line_id, r.weight_kg as hold
         from s join reservations r on r.product_id = s.product_id and r.format_id = s.format_id and r.kind = 'weight' and r.status = 'active'
         left join order_lines l on l.reservation_id = r.id
         left join orders o on o.id = l.order_id
        where s.held > s.stock
        order by s.product_id, s.format_id, coalesce(o.created_at, r.created_at), l.position`,
    );
    const out = new Map<string, number>();
    let key = '';
    let cum = 0;
    let stock = 0;
    for (const r of rows) {
      const k = `${r.product_id}:${r.format_id}`;
      if (k !== key) {
        key = k;
        cum = 0;
        stock = kgToTenths(r.stock);
      }
      const hold = kgToTenths(r.hold);
      cum += hold;
      const short = Math.min(hold, cum - stock);
      if (short > 0 && r.line_id) out.set(r.line_id, short);
    }
    return out;
  }

  async get(ctx: AuthContext, id: string, opts: { warehouse?: boolean } = {}): Promise<OrderView> {
    if (!UUID.test(id)) throw Errors.notFound();
    const { rows } = await this.pool.query(
      `select o.*, c.name as client, m.full_name as manager, cb.full_name as created_name
         from orders o join clients c on c.id = o.client_id left join users m on m.id = o.manager_id
         left join users cb on cb.id = o.created_by where o.id = $1`,
      [id],
    );
    const o = rows[0];
    if (!o || (!opts.warehouse && !(await this.ownCheck(ctx, o)))) throw Errors.notFound();
    const loc = ctx.user.locale;
    const { rows: lines } = await this.pool.query(
      `select l.*, p.category, m.name as m_name, t.name as t_name, p.density_gsm, f.width_cm, f.length_cm, f.sheets_per_pack,
              r.weight_kg as res_kg, r.status as res_status, r.expires_at, w.full_name as weighed_name
         from order_lines l join products p on p.id = l.product_id
         join manufacturers m on m.id = p.manufacturer_id join material_types t on t.id = p.type_id
         join product_formats f on f.id = l.format_id left join reservations r on r.id = l.reservation_id
         left join users w on w.id = l.weighed_by
        where l.order_id = $1 and (l.state <> 'replaced') order by l.position`,
      [id],
    );
    // Отменяется (docs/26): видны и позиции, отменённые сразу (их не резали).
    const showCancelled = o.status === 'cancelled' || o.status === 'cancelling';
    const stopping = o.status === 'cancelling' || o.status === 'closing';
    const visible = lines.filter((l) => showCancelled || l.state !== 'cancelled');
    const resIds = visible.map((l) => l.reservation_id).filter(Boolean);
    const { rows: units } = await this.pool.query(
      `select u.id, u.number, u.current_weight_kg as kg, u.state, u.reservation_id as res from stock_units u where u.reservation_id = any($1::uuid[])
       union all
       select u.id, u.number, -m.delta_kg as kg, 'issued' as state, m.reservation_id as res
         from stock_movements m join stock_units u on u.id = m.unit_id where m.type = 'issue' and m.reservation_id = any($1::uuid[])
       order by number`,
      [resIds],
    );
    const { rows: cuts } = await this.pool.query(
      `select cl.line_id, cl.share_kg, c.kind, c.taken_at, c.returned_at, c.used_kg, u.number, x.full_name as cutter,
              (select count(*)::int from roll_cut_lines z where z.cut_id = cl.cut_id) as lines_n
         from roll_cut_lines cl join roll_cuts c on c.id = cl.cut_id join stock_units u on u.id = c.unit_id
         left join users x on x.id = c.cutter_id where cl.line_id = any($1::uuid[]) order by coalesce(c.taken_at, c.returned_at)`,
      [visible.map((l) => l.id)],
    );
    const { rows: events } = await this.pool.query(
      `select e.id, e.at, e.type, e.data, u.full_name as by_name from order_events e left join users u on u.id = e.by_id
        where e.order_id = $1 order by e.id desc`,
      [id],
    );
    const { rows: req } = await this.pool.query(
      `select q.id, q.reason, q.requested_at, u.full_name as by_name from order_requests q left join users u on u.id = q.requested_by
        where q.order_id = $1 and q.kind = 'change' and q.status = 'pending'`,
      [id],
    );
    const short = await this.shortageByLine();
    const { rows: batchRows } = await this.pool.query(`select id, number, sheets, status, reserved_line_id from sheet_batches where reserved_line_id = any($1::uuid[]) order by number`, [visible.map((l) => l.id)]);
    const money = await this.finance.orderMoney(id);
    const { rows: meas } = await this.pool.query(
      `select m.*, c.full_name as cutter_name, b.full_name as by_name from sheet_measurements m left join users c on c.id = m.cutter_id
         left join users b on b.id = m.by_id where m.line_id = any($1::uuid[]) order by m.id`,
      [visible.map((l) => l.id)],
    );
    const { rows: rev } = await this.pool.query(`select o.pricing_reviewed_at, o.pricing_review_note, u.full_name from orders o left join users u on u.id = o.pricing_reviewed_by where o.id = $1`, [id]);
    const { rows: creditReq } = await this.pool.query(`select 1 from order_requests where order_id = $1 and kind = 'credit' and status = 'pending'`, [id]);
    const { rows: closeReq } = await this.pool.query(
      `select q.id, q.reason, q.requested_at, u.full_name as by_name from order_requests q left join users u on u.id = q.requested_by
        where q.order_id = $1 and q.kind = 'close' and q.status = 'pending'`,
      [id],
    );
    const { rows: wbs } = await this.pool.query(
      `select distinct w.id, w.number, w.status, w.created_at, w.issued_at from waybill_lines wl join waybills w on w.id = wl.waybill_id
        where wl.order_id = $1 order by w.created_at`,
      [id],
    );
    const inWaybill = (await this.activeWaybillLines(null, id)).map((r) => r.line_id);
    const lineViews: OrderLineView[] = visible.map((l) => {
      const us = units.filter((u) => u.res === l.reservation_id).map((u) => ({ id: u.id, number: u.number, weightKg: kg(u.kg)!, state: u.state }));
      const unitsKg = us.reduce((s, u) => s + kgToTenths(u.weightKg), 0);
      const weightKg =
        l.kind === 'sheets' ? String(Number(l.billed_kg).toFixed(3)) : tenthsToKg(unitsKg);
      const factRaw =
        (l.kind === 'sheets' || l.sheet_width_cm) && l.actual_sheets ? sheetsWeightRaw(num(l.sheet_width_cm)!, num(l.sheet_length_cm)!, l.density_gsm, l.actual_sheets) : null;
      const billedRaw = l.kind === 'sheets' ? sheetsWeightRaw(num(l.sheet_width_cm)!, num(l.sheet_length_cm)!, l.density_gsm, l.billed_sheets ?? l.sheets) : null;
      const lineCuts = cuts.filter((c) => c.line_id === l.id);
      // Расход рулона по позиции (ВР-13): рулон резали только для неё — весь расход; для нескольких заказов — её доля.
      const consumedTenths = lineCuts.reduce((x, c) => x + (c.lines_n === 1 && c.used_kg !== null ? kgToTenths(c.used_kg) : c.share_kg === null ? 0 : kgToTenths(c.share_kg)), 0);
      const dev = factRaw !== null && l.actual_kg ? weightDeviation(kgToTenths(l.actual_kg), factRaw) : null;
      return {
        id: l.id,
        position: l.position,
        kind: l.kind,
        productId: l.product_id,
        formatId: l.format_id,
        label: label(l, loc),
        format: fmt(l, loc),
        pick: l.pick,
        units: us,
        unitCount: l.unit_count,
        sheetWidthCm: num(l.sheet_width_cm),
        sheetLengthCm: num(l.sheet_length_cm),
        sheets: l.sheets,
        theoreticalKg: l.theoretical_kg,
        actualKg: kg(l.actual_kg),
        actualSheets: l.actual_sheets,
        billedKg: l.kind === 'sheets' ? String(Number(l.billed_kg).toFixed(3)) : null,
        billedSheets: l.billed_sheets,
        factState: l.fact_state,
        batchSheets: Number(l.batch_sheets),
        batches: batchRows.filter((b) => b.reserved_line_id === l.id).map((b) => ({ id: b.id, number: b.number, sheets: Number(b.sheets), status: b.status })),
        madeBefore: Number(l.made_before),
        factBilledKg: factRaw !== null && l.kind === 'sheets' ? payableSheetsKgText(factRaw) : null,
        deviationKg: dev?.diffKg ?? null,
        deviationPercent: dev?.percent ?? null,
        exactKg: billedRaw !== null ? rawKgText(billedRaw) : null,
        priceKind: l.price_kind,
        measurements: meas
          .filter((m) => m.line_id === l.id)
          .map(
            (m): SheetMeasurementView => ({
              id: String(m.id),
              kind: m.kind,
              attempt: m.attempt,
              sheets: m.sheets,
              actualKg: kg(m.actual_kg),
              theoreticalKg: m.theoretical_kg === null ? null : Number(m.theoretical_kg).toFixed(3),
              diffKg: m.diff_kg === null ? null : Number(m.diff_kg).toFixed(3),
              diffPercent: m.diff_percent === null ? null : Number(m.diff_percent).toFixed(2),
              within: m.within,
              units: m.units,
              cutter: m.cutter_name,
              by: m.by_name,
              reason: m.reason,
              at: m.at.toISOString(),
            }),
          ),
        consumedKg: lineCuts.some((c) => c.share_kg !== null) ? tenthsToKg(consumedTenths) : null,
        controlDiffKg: lineCuts.some((c) => c.share_kg !== null) && l.actual_kg ? tenthsToKg(consumedTenths - kgToTenths(l.actual_kg)) : null,
        weighedAt: l.weighed_at?.toISOString() ?? null,
        weighedBy: l.weighed_name,
        weightKg,
        priceUnit: priceUnitOf(l.category),
        basePrice: Number(l.base_price),
        discount: Number(l.discount),
        price: Number(l.price),
        floor: Number(l.floor),
        needsApproval: l.needs_approval,
        sum: Number(l.sum),
        reservedKg: l.res_status === 'active' ? (l.kind === 'sheets' ? kg(l.res_kg)! : tenthsToKg(unitsKg)) : '0.0',
        shortageKg: short.has(l.id) ? tenthsToKg(short.get(l.id)!) : null,
        cuts: cuts
          .filter((c) => c.line_id === l.id)
          .map((c) => ({
            unitNumber: c.number,
            cutter: c.cutter,
            takenAt: c.taken_at?.toISOString() ?? null,
            clientRoll: c.kind === 'client_roll',
            returnedAt: c.returned_at?.toISOString() ?? null,
            usedKg: kg(c.used_kg),
            shareKg: kg(c.share_kg),
          })),
        state: l.state,
        issuedAt: l.issued_at?.toISOString() ?? null,
      };
    });
    const until = visible.map((l) => (l.res_status === 'active' ? l.expires_at : null)).filter(Boolean) as Date[];
    const reserveUntil = until.length ? new Date(Math.min(...until.map((d) => d.getTime()))) : null;
    const status = o.status as OrderStatus;
    const mine = !opts.warehouse && (await this.ownCheck(ctx, o));
    const all = this.all(ctx);
    const issuedAny = lineViews.some((l) => l.state === 'issued');
    const sheetsOpen = lineViews.some((l) => l.state === 'open' && ((l.kind === 'sheets' && (l.sheets ?? 0) > l.batchSheets) || (l.kind === 'rolls' && l.sheetWidthCm !== null)));
    const anyCut = lineViews.some((l) => l.cuts.length > 0);
    const canWeigh = hasPermission(ctx.user, 'sheets_weight.all') || (hasPermission(ctx.user, 'sheets_weight.own') && mine);
    let wait: OrderView['cancelling'] = null;
    if (stopping) {
      const p = await this.cutterPending(this.db, o.id);
      const started = events.find((e) => e.type === (status === 'cancelling' ? 'cancel_started' : 'close_started'));
      const reports = events
        .filter((e) => e.type === 'rolls_reported' && visible.some((l) => l.id === e.data.line && l.state === 'open'))
        .map((e) => ({
          lineId: String(e.data.line),
          units: e.data.units as Array<{ unit: string; untouched: boolean; before: string; remainder: string; used: string }>,
          usedKg: String(e.data.usedKg),
          sheets: Number(e.data.sheets),
          kg: String(e.data.kg),
          factReason: (e.data.factReason as string | null) ?? null,
          reason: (e.data.reason as string | null) ?? null,
          by: e.by_name as string | null,
          at: e.at.toISOString() as string,
        }));
      wait = { at: started?.at.toISOString() ?? o.updated_at.toISOString(), by: started?.by_name ?? null, ...p, reports, ready: OrdersService.ready(p) };
    }
    const cancelling = status === 'cancelling' ? wait : null;
    const closing = status === 'closing' ? wait : null;
    return {
      id: o.id,
      number: o.number,
      clientId: o.client_id,
      clientName: o.client,
      managerId: o.manager_id,
      managerName: o.manager,
      status,
      approval: o.approval,
      approvalNote: o.approval_note,
      urgent: o.urgent,
      note: o.note,
      reserveDays: o.reserve_days,
      reserveUntil: reserveUntil?.toISOString() ?? null,
      reserveExpired: reserveUntil !== null && reserveUntil.getTime() < Date.now(),
      total: Number(o.total),
      money,
      totalKg: tenthsToKg(
        lineViews.filter((l) => l.state !== 'cancelled').reduce((s, l) => s + (l.kind === 'packs' ? 0 : kgToTenths(l.kind === 'sheets' ? tenthsToKg(reserveTenths(l.billedKg!)) : l.weightKg!)), 0),
      ),
      createdAt: o.created_at.toISOString(),
      createdBy: o.created_name,
      cancelReason: o.cancel_reason,
      cancelling,
      closing,
      version: o.version,
      lines: lineViews,
      events: events.map((e): OrderEventView => ({ id: String(e.id), at: e.at.toISOString(), by: e.by_name, type: e.type, data: e.data })),
      changeRequest: req[0] ? { id: req[0].id, reason: req[0].reason, by: req[0].by_name, at: req[0].requested_at.toISOString() } : null,
      closeRequest: closeReq[0] ? { id: closeReq[0].id, reason: closeReq[0].reason, by: closeReq[0].by_name, at: closeReq[0].requested_at.toISOString() } : null,
      closedAt: o.closed_at?.toISOString() ?? null,
      closeReason: o.close_reason,
      pricingRule: o.pricing_rule,
      pricingReviewed: rev[0]?.pricing_reviewed_at ? { at: rev[0].pricing_reviewed_at.toISOString(), by: rev[0].full_name, note: rev[0].pricing_review_note } : null,
      waybills: wbs.map((w) => ({ id: w.id, number: w.number, status: w.status, createdAt: w.created_at.toISOString(), issuedAt: w.issued_at?.toISOString() ?? null })),
      inWaybill,
      can: {
        edit: mine && (status === 'placed' || status === 'ready') && !issuedAny && !o.workshop_at && inWaybill.length === 0,
        cancel: mine && (status === 'placed' || status === 'ready' || status === 'in_workshop') && !issuedAny && inWaybill.length === 0 && (all || (!o.workshop_at && status !== 'in_workshop')),
        toWorkshop: mine && status === 'placed' && sheetsOpen && (o.approval === 'none' || o.approval === 'approved'),
        returnFromWorkshop: all && status === 'in_workshop' && !anyCut,
        resolveFact: canWeigh && (status === 'in_workshop' || status === 'ready' || stopping),
        requestCredit: mine && ACTIVE.includes(status) && (money.credit === 'none' || money.credit === 'rejected') && money.left > 0,
        decideCredit: !opts.warehouse && hasPermission(ctx.user, 'approvals.decide') && creditReq.length > 0,
        requestChange: !all && mine && (status === 'in_workshop' || (status === 'ready' && Boolean(o.workshop_at))) && !issuedAny && !req[0],
        decide: !opts.warehouse && hasPermission(ctx.user, 'approvals.decide'),
        issue: hasPermission(ctx.user, 'issue.goods') && (status === 'ready' || status === 'partially_issued'),
        extend: hasPermission(ctx.user, 'approvals.decide') && reserveUntil !== null && !stopping,
        invoice: mine && status !== 'cancelled' && !stopping,
        waybill:
          mine &&
          (status === 'ready' || status === 'partially_issued') &&
          (o.approval === 'none' || o.approval === 'approved') &&
          lineViews.some((l) => l.state === 'open' && !inWaybill.includes(l.id) && ((l.kind !== 'sheets' && !l.sheetWidthCm) || l.factState === 'ok')),
        closeByFact: mine && status === 'partially_issued' && !lineViews.some((l) => l.batchSheets > 0) && inWaybill.length === 0 && closeReq.length === 0,
        closeNeedsApproval: !hasPermission(ctx.user, 'approvals.decide') && (Boolean(o.workshop_at) || money.paid > lineViews.filter((l) => l.state === 'issued').reduce((x, l) => x + l.sum, 0)),
        decideClose: !opts.warehouse && hasPermission(ctx.user, 'approvals.decide') && closeReq.length > 0,
        reviewPricing: !opts.warehouse && hasPermission(ctx.user, 'approvals.decide') && o.pricing_rule === 'v1' && !rev[0]?.pricing_reviewed_at && status !== 'cancelled',
        finishCancel: !opts.warehouse && all && status === 'cancelling' && Boolean(cancelling?.ready),
        finishClose: !opts.warehouse && all && status === 'closing' && Boolean(closing?.ready),
      },
    };
  }

  /** «Мои дела» (З6-1, З6-4): согласования, просроченные резервы и нехватка — главному менеджеру. */
  async attention(ctx: AuthContext): Promise<OrdersAttention> {
    const decide = hasPermission(ctx.user, 'approvals.decide');
    const v = this.visibleWhere(ctx);
    const out: OrdersAttention = { approvals: [], expired: [], shortages: [], rejected: 0, legacy: [], cancelling: [] };
    // Заказы «Отменяется» (docs/26) и «Закрывается» (docs/27): ГМ видит, какие можно завершить.
    if (this.all(ctx)) {
      const { rows } = await this.pool.query(
        `select o.id, o.number, o.status, c.name as client from orders o join clients c on c.id = o.client_id where o.status in ('cancelling', 'closing') order by o.updated_at`,
      );
      for (const r of rows) {
        const p = await this.cutterPending(this.db, r.id);
        out.cancelling.push({ orderId: r.id, number: r.number, clientName: r.client, ready: OrdersService.ready(p), kind: r.status === 'closing' ? 'close' : 'cancel' });
      }
    }
    if (decide) {
      const { rows } = await this.pool.query(
        `select q.kind, q.reason, q.requested_at, o.id, o.number, o.total, c.name as client, m.full_name as manager
           from order_requests q join orders o on o.id = q.order_id join clients c on c.id = o.client_id left join users m on m.id = o.manager_id
          where q.status = 'pending' order by q.requested_at`,
      );
      out.approvals = rows.map((r) => ({ orderId: r.id, number: r.number, clientName: r.client, managerName: r.manager, kind: r.kind, reason: r.reason, total: Number(r.total), at: r.requested_at.toISOString() }));
    }
    // ВР-16: заказы прежнего правила +0,75 %, которые не пересчитаны (оплата, выдача, закрыт) — на проверку ГМ.
    if (decide) {
      const { rows } = await this.pool.query(
        `select o.id, o.number, o.status, o.total, c.name as client,
                exists (select 1 from payment_allocations a where a.order_id = o.id) as paid,
                exists (select 1 from order_lines l where l.order_id = o.id and l.state = 'issued') as issued
           from orders o join clients c on c.id = o.client_id
          where o.pricing_rule = 'v1' and o.status <> 'cancelled' and o.pricing_reviewed_at is null
          order by o.created_at`,
      );
      out.legacy = rows.map((r) => ({
        orderId: r.id,
        number: r.number,
        clientName: r.client,
        status: r.status,
        total: Number(r.total),
        reason: r.status === 'closed' ? 'closed' : r.issued ? 'issued' : 'paid',
      }));
    }
    // Просроченные резервы: главный менеджер видит все, менеджер — свои.
    const { rows: exp } = await this.pool.query(
      `select o.id, o.number, c.name as client, m.full_name as manager, min(r.expires_at) as until,
              coalesce(sum(case when r.kind = 'weight' then r.weight_kg else (select sum(u.current_weight_kg) from stock_units u where u.reservation_id = r.id) end), 0) as kg
         from reservations r join orders o on o.id = r.order_id join clients c on c.id = o.client_id left join users m on m.id = o.manager_id
        where r.status = 'active' and r.expires_at < now() and ${v.where}
        group by o.id, o.number, c.name, m.full_name order by min(r.expires_at)`,
      v.args,
    );
    out.expired = exp.map((r) => ({ orderId: r.id, number: r.number, clientName: r.client, managerName: r.manager, reserveUntil: r.until.toISOString(), reservedKg: kg(r.kg)! }));
    if (decide) {
      const short = await this.shortageByLine();
      if (short.size) {
        const { rows } = await this.pool.query(
          `select l.id, l.product_id, l.format_id, o.id as order_id, o.number, m.name as m_name, t.name as t_name, p.density_gsm,
                  f.width_cm, f.length_cm, f.sheets_per_pack
             from order_lines l join orders o on o.id = l.order_id join products p on p.id = l.product_id
             join manufacturers m on m.id = p.manufacturer_id join material_types t on t.id = p.type_id join product_formats f on f.id = l.format_id
            where l.id = any($1::uuid[]) order by o.created_at`,
          [[...short.keys()]],
        );
        const groups = new Map<string, OrdersAttention['shortages'][number]>();
        for (const r of rows) {
          const k = `${r.product_id}:${r.format_id}`;
          const g = groups.get(k) ?? { label: label(r, ctx.user.locale), format: fmt(r, ctx.user.locale), shortageKg: '0.0', orders: [] };
          g.orders.push({ orderId: r.order_id, number: r.number, shortageKg: tenthsToKg(short.get(r.id)!) });
          g.shortageKg = tenthsToKg(kgToTenths(g.shortageKg) + short.get(r.id)!);
          groups.set(k, g);
        }
        out.shortages = [...groups.values()];
      }
    } else {
      const { rows } = await this.pool.query(
        `select count(*)::int as n from orders o join clients c on c.id = o.client_id where ${v.where} and o.approval = 'rejected' and o.status in ('placed', 'ready')`,
        v.args,
      );
      out.rejected = rows[0].n;
    }
    return out;
  }

  /** Склад: заказы, готовые к выдаче (без денег — склад видит товар и вес); выдаются по накладной (У9-5). */
  async toIssue(ctx: AuthContext) {
    const { rows } = await this.pool.query(
      `select o.id, o.number, o.status, o.urgent, o.approval, c.name as client, m.full_name as manager, o.updated_at
         from orders o join clients c on c.id = o.client_id left join users m on m.id = o.manager_id
        where o.status in ('ready', 'partially_issued') and o.approval in ('none', 'approved')
        order by o.urgent desc, o.updated_at`,
    );
    const out = [];
    for (const r of rows) {
      const view = await this.get(ctx, r.id, { warehouse: true });
      out.push({
        id: r.id,
        number: r.number,
        status: r.status,
        urgent: r.urgent,
        clientName: r.client,
        managerName: r.manager,
        // Ф8-2: склад сразу видит, разрешена ли выдача; деньги склад не видит.
        issueAllowed: view.money.issueAllowed,
        wholeOnly: view.lines.some((l) => l.batchSheets > 0),
        inWaybill: view.inWaybill,
        lines: view.lines
          .filter((l) => l.state !== 'cancelled')
          .map((l) => ({
            id: l.id,
            kind: l.kind,
            label: l.label,
            format: l.format,
            units: l.units,
            sheet: l.sheetWidthCm ? `${l.sheetWidthCm}×${l.sheetLengthCm}` : null,
            sheets: l.kind === 'sheets' ? l.billedSheets : l.actualSheets,
            weightKg: l.weightKg,
            state: l.state,
            productId: l.productId,
            formatId: l.formatId,
          })),
      });
    }
    return out;
  }
}
