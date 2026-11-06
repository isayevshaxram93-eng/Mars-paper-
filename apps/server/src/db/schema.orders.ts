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
  },
  (t) => [
    uniqueIndex('orders_number_key').on(t.number),
    uniqueIndex('orders_idempotency_key').on(t.idempotencyKey),
    index('orders_manager_idx').on(t.managerId, t.createdAt),
    index('orders_client_idx').on(t.clientId, t.createdAt),
    index('orders_status_idx').on(t.status),
    check(
      'orders_status_check',
      sql`${t.status} in ('placed', 'in_workshop', 'ready', 'partially_issued', 'issued', 'closed', 'cancelled')`,
    ),
    check('orders_approval_check', sql`${t.approval} in ('none', 'pending', 'approved', 'rejected')`),
    check('orders_days_check', sql`${t.reserveDays} in (1, 3, 7)`),
    check('orders_total_check', sql`${t.total} >= 0`),
    check('orders_cancel_check', sql`(${t.status} = 'cancelled') = (${t.cancelReason} is not null)`),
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
    actualKg: numeric('actual_kg', { precision: 12, scale: 1 }),
    weighedAt: timestamp('weighed_at', { withTimezone: true }),
    weighedBy: uuid('weighed_by').references(() => users.id),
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
  },
  (t) => [
    index('order_lines_order_idx').on(t.orderId, t.position),
    uniqueIndex('order_lines_reservation_key').on(t.reservationId),
    check('order_lines_kind_check', sql`${t.kind} in ('rolls', 'sheets', 'packs')`),
    check('order_lines_state_check', sql`${t.state} in ('open', 'issued', 'cancelled', 'replaced')`),
    check('order_lines_pick_check', sql`(${t.kind} = 'sheets') = (${t.pick} is null) and (${t.pick} is null or ${t.pick} in ('manual', 'auto'))`),
    check(
      'order_lines_sheets_check',
      sql`(${t.kind} = 'sheets') = (${t.sheets} is not null and ${t.sheetWidthCm} is not null and ${t.sheetLengthCm} is not null and ${t.theoreticalKg} is not null)`,
    ),
    check('order_lines_sheets_positive', sql`${t.sheets} is null or ${t.sheets} > 0`),
    check('order_lines_actual_check', sql`${t.actualKg} is null or (${t.kind} = 'sheets' and ${t.actualKg} > 0)`),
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
    check('order_requests_kind_check', sql`${t.kind} in ('price', 'change')`),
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
    takenAt: timestamp('taken_at', { withTimezone: true }).notNull().defaultNow(),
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
