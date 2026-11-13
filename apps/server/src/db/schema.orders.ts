import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { productFormats, products } from './schema.catalog';
import { clients } from './schema.clients';
import { reservations, stockUnits } from './schema.stock';
import { users } from './schema';

// ======================= Заказы (Шаг 6) =======================
// ТЗ 1.1, разделы 3.4, 4, 7; решения З6-1…З6-6 (docs/14).
// Заказы не удаляются (№84); история заказа только дополняется.

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Z-000001 — сквозная нумерация (№50). */
    number: text('number').notNull(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    /** Чей заказ: менеджер, который его оформил. */
    managerId: uuid('manager_id')
      .notNull()
      .references(() => users.id),
    status: text('status').notNull().default('placed'),
    approval: text('approval').notNull().default('none'),
    approvalNote: text('approval_note'),
    urgent: boolean('urgent').notNull().default(false),
    note: text('note'),
    /** З6-1: срок резерва 1, 3 или 7 дней. */
    reserveDays: integer('reserve_days').notNull().default(3),
    /** Итог заказа, целые сумы (Ц4-2). */
    total: bigint('total', { mode: 'number' }).notNull().default(0),
    /** Продажа в долг (Ф8-2…Ф8-4): none — без долга; requested — ждёт главного менеджера; approved; rejected. */
    credit: text('credit').notNull().default('none'),
    /** Срок оплаты в днях после выдачи (Ф8-3): из карточки клиента или решения главного менеджера. */
    creditDays: integer('credit_days'),
    /** Кто разрешил долг сверх лимита; пусто — в пределах лимита (автоматически). */
    creditBy: uuid('credit_by').references(() => users.id),
    /** Срок оплаты долга: дата выдачи + дни (Ф8-1, Ф8-3). */
    dueAt: timestamp('due_at', { withTimezone: true }),
    /** Номер версии — защита от одновременного изменения одного заказа. */
    version: integer('version').notNull().default(1),
    idempotencyKey: text('idempotency_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by').references(() => users.id),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    workshopAt: timestamp('workshop_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelledBy: uuid('cancelled_by').references(() => users.id),
    cancelReason: text('cancel_reason'),
    /** «Закрыт» (У9-8): полная выдача или «Закрыть по факту» (У9-22, У9-26). */
    closedAt: timestamp('closed_at', { withTimezone: true }),
    closedBy: uuid('closed_by').references(() => users.id),
    closeReason: text('close_reason'),
    /** Правило расчёта (ВР-16): v1 — с +0,75 % (до 11 ноября), v2 — расчётный вес в целых кг. */
    pricingRule: text('pricing_rule').notNull().default('v2'),
    /** ГМ проверил заказ, оставшийся по прежнему правилу (ВР-16). */
    pricingReviewedAt: timestamp('pricing_reviewed_at', { withTimezone: true }),
    pricingReviewedBy: uuid('pricing_reviewed_by').references(() => users.id),
    pricingReviewNote: text('pricing_review_note'),
  },
  (t) => [
    check('orders_pricing_rule_check', sql`${t.pricingRule} in ('v1', 'v2')`),
    uniqueIndex('orders_number_key').on(t.number),
    uniqueIndex('orders_idempotency_key').on(t.idempotencyKey),
    index('orders_manager_idx').on(t.managerId, t.createdAt),
    index('orders_client_idx').on(t.clientId, t.createdAt),
    index('orders_status_idx').on(t.status),
    check(
      'orders_status_check',
      sql`${t.status} in ('placed', 'in_workshop', 'ready', 'partially_issued', 'issued', 'closed', 'closing', 'cancelling', 'cancelled')`,
    ),
    check('orders_approval_check', sql`${t.approval} in ('none', 'pending', 'approved', 'rejected')`),
    check('orders_days_check', sql`${t.reserveDays} in (1, 3, 7)`),
    check('orders_total_check', sql`${t.total} >= 0`),
    check('orders_credit_check', sql`${t.credit} in ('none', 'requested', 'approved', 'rejected') and (${t.creditDays} is null or ${t.creditDays} between 0 and 365)`),
    check('orders_cancel_check', sql`(${t.status} in ('cancelling', 'cancelled')) = (${t.cancelReason} is not null)`),
  ],
);

/**
 * Позиция заказа (№51): целые рулоны (бумага, ламинация), листы на резку, пачки из Китая.
 * Цена и скидка записываются в позицию и после оформления не меняются (№94, №146).
 */
export const orderLines = pgTable(
  'order_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    position: integer('position').notNull(),
    kind: text('kind').notNull(),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id),
    /** Формат рулона (листы на резку — рулон, из которого режут) или пачки. */
    formatId: uuid('format_id')
      .notNull()
      .references(() => productFormats.id),
    /** Рулоны и пачки: выбраны менеджером или подобраны программой (З6-5). */
    pick: text('pick'),
    unitCount: integer('unit_count'),
    sheetWidthCm: numeric('sheet_width_cm', { precision: 6, scale: 1 }),
    sheetLengthCm: numeric('sheet_length_cm', { precision: 6, scale: 1 }),
    sheets: integer('sheets'),
    theoreticalKg: numeric('theoretical_kg', { precision: 12, scale: 3 }),
    /** Вес к оплате (Л-1): теоретический вес × 1,0075 для количества к оплате, три знака. */
    billedKg: numeric('billed_kg', { precision: 14, scale: 3 }),
    /** Количество листов к оплате (Л-6): заказано, затем факт или согласованное с клиентом. */
    billedSheets: integer('billed_sheets'),
    /** Листы из готовых партий склада в этой позиции (Л-8, смешанный заказ); остальное режется. */
    batchSheets: integer('batch_sheets').notNull().default(0),
    /** Теоретический вес части на резку — по нему резерв бумаги (решение 3). */
    cutTheoreticalKg: numeric('cut_theoretical_kg', { precision: 12, scale: 3 }),
    /** Дорезка недостачи (решение 9): уже изготовлено до дорезки. */
    madeBefore: integer('made_before').notNull().default(0),
    madeBeforeKg: numeric('made_before_kg', { precision: 12, scale: 1 }).notNull().default('0'),
    /** Факт резчика (Л-5): вес готовых листов (сверка) и их количество. */
    actualKg: numeric('actual_kg', { precision: 12, scale: 1 }),
    actualSheets: integer('actual_sheets'),
    weighedAt: timestamp('weighed_at', { withTimezone: true }),
    weighedBy: uuid('weighed_by').references(() => users.id),
    /**
     * Целый рулон с резкой (Л-2, ВР-6): при отмене или «Закрыть по факту» резчик подтверждает каждый рулон
     * позиции — «не трогал» или остаток (docs/27). Кто и когда ввёл.
     */
    rollReportAt: timestamp('roll_report_at', { withTimezone: true }),
    rollReportBy: uuid('roll_report_by').references(() => users.id),
    /**
     * Проверка факта (Л-5, Л-6): none — факта нет; weight_recheck — вес вне допуска, нужна повторная
     * проверка резчиком; weight_confirm — после проверки ждёт подтверждения менеджера;
     * count_agree — количество вне допуска, нужно согласование с клиентом; ok — проверено.
     */
    factState: text('fact_state'),
    basePrice: bigint('base_price', { mode: 'number' }).notNull(),
    maxDiscount: bigint('max_discount', { mode: 'number' }).notNull(),
    minPrice: bigint('min_price', { mode: 'number' }),
    discount: bigint('discount', { mode: 'number' }).notNull().default(0),
    price: bigint('price', { mode: 'number' }).notNull(),
    floor: bigint('floor', { mode: 'number' }).notNull(),
    needsApproval: boolean('needs_approval').notNull().default(false),
    sum: bigint('sum', { mode: 'number' }).notNull().default(0),
    reservationId: uuid('reservation_id').references(() => reservations.id),
    state: text('state').notNull().default('open'),
    issuedAt: timestamp('issued_at', { withTimezone: true }),
    issuedBy: uuid('issued_by').references(() => users.id),
    /** Вид продажи (ВР-4): plain — без резки, cut — с резкой (листы, целый рулон с резкой), pack — пачки. */
    priceKind: text('price_kind').notNull().default('plain'),
    pricingRule: text('pricing_rule').notNull().default('v2'),
  },
  (t) => [
    check('order_lines_price_kind_check', sql`${t.priceKind} in ('plain', 'cut', 'pack') and ${t.pricingRule} in ('v1', 'v2')`),
    index('order_lines_order_idx').on(t.orderId, t.position),
    uniqueIndex('order_lines_reservation_key').on(t.reservationId),
    check('order_lines_kind_check', sql`${t.kind} in ('rolls', 'sheets', 'packs')`),
    check('order_lines_state_check', sql`${t.state} in ('open', 'issued', 'cancelled', 'replaced')`),
    check('order_lines_pick_check', sql`(${t.kind} = 'sheets') = (${t.pick} is null) and (${t.pick} is null or ${t.pick} in ('manual', 'auto'))`),
    check(
      'order_lines_sheets_check',
      sql`(${t.kind} = 'sheets') = (${t.sheets} is not null and ${t.theoreticalKg} is not null) and (${t.kind} = 'packs') <= (${t.sheetWidthCm} is null) and (${t.sheetWidthCm} is null) = (${t.sheetLengthCm} is null) and (${t.kind} <> 'sheets' or ${t.sheetWidthCm} is not null)`,
    ),
    check('order_lines_sheets_positive', sql`${t.sheets} is null or ${t.sheets} > 0`),
    check(
      'order_lines_roll_report_check',
      sql`(${t.rollReportAt} is null) = (${t.rollReportBy} is null) and (${t.rollReportAt} is null or (${t.kind} = 'rolls' and ${t.sheetWidthCm} is not null))`,
    ),
    check('order_lines_actual_check', sql`${t.actualKg} is null or ((${t.kind} = 'sheets' or ${t.sheetWidthCm} is not null) and ${t.actualKg} > 0)`),
    check(
      'order_lines_fact_check',
      sql`(${t.kind} = 'sheets') = (${t.billedKg} is not null and ${t.billedSheets} is not null)
          and (${t.factState} is null or ${t.factState} in ('none', 'weight_recheck', 'weight_confirm', 'count_agree', 'ok'))
          and ((${t.kind} = 'sheets') <= (${t.factState} is not null))
          and (${t.kind} <> 'rolls' or (${t.factState} is not null) = (${t.sheetWidthCm} is not null))
          and (${t.actualSheets} is null or ${t.actualSheets} > 0) and (${t.billedSheets} is null or ${t.billedSheets} > 0)
          and ${t.batchSheets} >= 0 and ${t.madeBefore} >= 0 and (${t.sheets} is null or ${t.batchSheets} <= ${t.sheets})`,
    ),
    check('order_lines_money_check', sql`${t.price} > 0 and ${t.discount} >= 0 and ${t.sum} >= 0 and ${t.price} = ${t.basePrice} - ${t.discount}`),
  ],
);

/** История заказа (№84, У-3): кто, когда и что изменил. Только добавляется. */
export const orderEvents = pgTable(
  'order_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    byId: uuid('by_id').references(() => users.id),
    type: text('type').notNull(),
    data: jsonb('data').notNull().default({}),
  },
  (t) => [index('order_events_order_idx').on(t.orderId, t.id)],
);

/**
 * Запросы главному менеджеру по заказу: цена ниже порога (№57) и изменение после передачи
 * в цех (Р-09). Один открытый запрос каждого вида на заказ.
 */
export const orderRequests = pgTable(
  'order_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('pending'),
    reason: text('reason'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    requestedBy: uuid('requested_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decidedBy: uuid('decided_by').references(() => users.id),
    decisionNote: text('decision_note'),
  },
  (t) => [
    uniqueIndex('order_requests_pending_key').on(t.orderId, t.kind).where(sql`${t.status} = 'pending'`),
    check('order_requests_kind_check', sql`${t.kind} in ('price', 'change', 'credit', 'close')`),
    check('order_requests_status_check', sql`${t.status} in ('pending', 'approved', 'rejected', 'withdrawn')`),
  ],
);

/**
 * Резка (З6-2, З6-3): рулон взят резчиком для выбранных позиций; при вводе остатка
 * расход = вес до резки − остаток.
 */
export const rollCuts = pgTable(
  'roll_cuts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    unitId: uuid('unit_id')
      .notNull()
      .references(() => stockUnits.id),
    cutterId: uuid('cutter_id')
      .notNull()
      .references(() => users.id),
    beforeKg: numeric('before_kg', { precision: 12, scale: 1 }).notNull(),
    /**
     * take — резчик взял рулон («Взять рулон»): время взятия известно.
     * client_roll — целый рулон клиента с резкой (Л-2, ВР-6, docs/27): взятия в программе нет, время начала резки
     * неизвестно (taken_at пусто); returned_at — когда резчик ввёл остаток, cutter_id — кто ввёл.
     */
    kind: text('kind').notNull().default('take'),
    takenAt: timestamp('taken_at', { withTimezone: true }).defaultNow(),
    remainderKg: numeric('remainder_kg', { precision: 12, scale: 1 }),
    usedKg: numeric('used_kg', { precision: 12, scale: 1 }),
    /** Расход сверх резерва выбранных заказов (отходы, листы тяжелее расчёта; З6-4). */
    extraKg: numeric('extra_kg', { precision: 12, scale: 1 }),
    returnedAt: timestamp('returned_at', { withTimezone: true }),
  },
  (t) => [
    // Рулон в работе — одна открытая резка.
    uniqueIndex('roll_cuts_open_key').on(t.unitId).where(sql`${t.returnedAt} is null`),
    check(
      'roll_cuts_kind_check',
      sql`${t.kind} in ('take', 'client_roll') and (${t.kind} = 'client_roll' or ${t.takenAt} is not null)
          and (${t.kind} = 'take' or (${t.takenAt} is null and ${t.returnedAt} is not null))`,
    ),
    check(
      'roll_cuts_return_check',
      sql`(${t.returnedAt} is null) = (${t.remainderKg} is null) and (${t.returnedAt} is null) = (${t.usedKg} is null)
          and (${t.usedKg} is null or (${t.usedKg} >= 0 and ${t.usedKg} + ${t.remainderKg} = ${t.beforeKg}))`,
    ),
  ],
);

/** Какие позиции резались из рулона (№128–130) и сколько расхода пришлось на каждую. */
export const rollCutLines = pgTable(
  'roll_cut_lines',
  {
    cutId: uuid('cut_id')
      .notNull()
      .references(() => rollCuts.id),
    lineId: uuid('line_id')
      .notNull()
      .references(() => orderLines.id),
    shareKg: numeric('share_kg', { precision: 12, scale: 1 }),
  },
  (t) => [
    primaryKey({ columns: [t.cutId, t.lineId] }),
    index('roll_cut_lines_line_idx').on(t.lineId),
    check('roll_cut_lines_share_check', sql`${t.shareKg} is null or ${t.shareKg} >= 0`),
  ],
);

// ======================= Готовые листы (Л-6, Л-7, docs/17) =======================

/**
 * Партия готовых листов: лишние листы, от которых клиент отказался (Л-6), приходят на склад
 * сами, без подтверждения (Л-7). Одна партия на позицию заказа — повторный приход невозможен.
 * Продажа партий — Этап 2 (Л-8).
 */
export const sheetBatches = pgTable(
  'sheet_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** G-000001 — сквозная нумерация. */
    number: text('number').notNull(),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id),
    sheetWidthCm: numeric('sheet_width_cm', { precision: 6, scale: 1 }).notNull(),
    sheetLengthCm: numeric('sheet_length_cm', { precision: 6, scale: 1 }).notNull(),
    densityGsm: integer('density_gsm').notNull(),
    sheets: integer('sheets').notNull(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    lineId: uuid('line_id')
      .notNull()
      .references(() => orderLines.id),
    cutterId: uuid('cutter_id').references(() => users.id),
    /** surplus — лишние листы (Л-7); closed — изготовленные невыданные листы при «Закрыть по факту» (У9-22). */
    source: text('source').notNull().default('surplus'),
    status: text('status').notNull().default('available'),
    /** Формат рулона, из которого резали партию. */
    formatId: uuid('format_id').references(() => productFormats.id),
    /** Позиция заказа, в которую партия продаётся целиком (Л-8). */
    reservedLineId: uuid('reserved_line_id').references(() => orderLines.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by').references(() => users.id),
    /** Фактический вес партии — только контроль (ВР-12); на оплату не влияет. */
    weightKg: numeric('weight_kg', { precision: 10, scale: 1 }),
    weighedBy: uuid('weighed_by').references(() => users.id),
    weighedAt: timestamp('weighed_at', { withTimezone: true }),
  },
  (t) => [
    check('sheet_batches_weight_check', sql`${t.weightKg} is null or ${t.weightKg} > 0`),
    uniqueIndex('sheet_batches_number_key').on(t.number),
    uniqueIndex('sheet_batches_line_key').on(t.lineId, t.source),
    check('sheet_batches_source_check', sql`${t.source} in ('surplus', 'closed', 'cancelled')`),
    index('sheet_batches_product_idx').on(t.productId, t.status),
    check('sheet_batches_sheets_check', sql`${t.sheets} > 0`),
    check('sheet_batches_status_check', sql`${t.status} in ('available', 'reserved', 'sold') and (${t.status} = 'available') = (${t.reservedLineId} is null)`),
  ],
);

/** История движения партии (Л-7). Только добавляется. */
export const sheetBatchMoves = pgTable(
  'sheet_batch_moves',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    batchId: uuid('batch_id')
      .notNull()
      .references(() => sheetBatches.id),
    type: text('type').notNull(),
    sheets: integer('sheets').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    byId: uuid('by_id').references(() => users.id),
  },
  (t) => [index('sheet_batch_moves_batch_idx').on(t.batchId, t.id), check('sheet_batch_moves_type_check', sql`${t.type} in ('receipt', 'reserve', 'release', 'issue')`)],
);

/** Параметры программы (Л-6: порог по количеству листов). Изменения — в журнале. */
export const appSettings = pgTable('app_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid('updated_by').references(() => users.id),
});

/**
 * История измерений резчика (ВР-9, ВР-10, docs/20): каждое измерение и подтверждение — отдельная строка,
 * только добавление. Вес резчика — контроль производства; на сумму клиента не влияет.
 */
export const sheetMeasurements = pgTable(
  'sheet_measurements',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    lineId: uuid('line_id')
      .notNull()
      .references(() => orderLines.id),
    /** fact — первое измерение, recheck — повторное, recut — дорезка, confirm — подтверждение менеджера. */
    kind: text('kind').notNull(),
    attempt: integer('attempt').notNull(),
    sheets: integer('sheets'),
    actualKg: numeric('actual_kg', { precision: 12, scale: 1 }),
    theoreticalKg: numeric('theoretical_kg', { precision: 14, scale: 3 }),
    diffKg: numeric('diff_kg', { precision: 14, scale: 3 }),
    diffPercent: numeric('diff_percent', { precision: 9, scale: 2 }),
    within: boolean('within'),
    /** Рулоны, из которых резали позицию (номера). */
    units: jsonb('units').notNull(),
    cutterId: uuid('cutter_id').references(() => users.id),
    byId: uuid('by_id')
      .notNull()
      .references(() => users.id),
    reason: text('reason'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('sheet_measurements_line_idx').on(t.lineId, t.id),
    check('sheet_measurements_kind_check', sql`${t.kind} in ('fact', 'recheck', 'recut', 'confirm')`),
  ],
);
