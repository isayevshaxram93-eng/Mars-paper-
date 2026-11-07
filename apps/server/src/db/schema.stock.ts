import { sql } from 'drizzle-orm';
import {
  bigserial,
  check,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { manufacturers, productFormats, products } from './schema.catalog';
import { users } from './schema';

// ======================= Склад-минимум (Шаг 5) =======================
// ТЗ 1.1, разделы 3.6, 4 и 5; решения С5-1…С5-4 (docs/13).
// Главное правило: вес рулона меняется только вместе с записью движения в той же транзакции.
// Это проверяет сама база (см. миграцию): остаток всегда равен сумме движений.

/** Сквозная нумерация документов и рулонов (№50): P-000001, R-000001, U-000001. */
export const documentSequences = pgTable('document_sequences', {
  prefix: text('prefix').primaryKey(),
  nextValue: integer('next_value').notNull().default(1),
});

/**
 * Поступление (У-1, №23): главный менеджер вводит, заведующий складом проверяет и подтверждает.
 * До подтверждения бумага недоступна. Поступление не удаляется: ошибочное отменяют.
 */
export const receipts = pgTable(
  'receipts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    number: text('number').notNull(),
    status: text('status').notNull().default('awaiting'),
    note: text('note'),
    /** Ключ повторного нажатия: второй раз то же поступление не создаётся (ТЗ 1.1, раздел 4.4). */
    idempotencyKey: text('idempotency_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decidedBy: uuid('decided_by').references(() => users.id),
  },
  (t) => [
    uniqueIndex('receipts_number_key').on(t.number),
    uniqueIndex('receipts_idempotency_key').on(t.idempotencyKey),
    check('receipts_status_check', sql`${t.status} in ('awaiting', 'confirmed', 'cancelled')`),
  ],
);

/** Группа одинаковых рулонов в поступлении (№9): товар, формат, себестоимость за кг в USD (С5-2). */
export const receiptGroups = pgTable(
  'receipt_groups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    receiptId: uuid('receipt_id')
      .notNull()
      .references(() => receipts.id),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id),
    formatId: uuid('format_id')
      .notNull()
      .references(() => productFormats.id),
    costPerKgUsd: numeric('cost_per_kg_usd', { precision: 12, scale: 2 }),
  },
  (t) => [
    index('receipt_groups_receipt_idx').on(t.receiptId),
    check('receipt_groups_cost_check', sql`${t.costPerKgUsd} is null or ${t.costPerKgUsd} > 0`),
  ],
);

/**
 * Единица учёта (№100): рулон бумаги, рулон ламинации или упаковка листов из Китая.
 * Номер присваивает программа (С5-1). Вес — с точностью 0,1 кг (В-01) и не бывает отрицательным (№60).
 * Состояния (ТЗ 1.1, раздел 4.1): на приёмке → свободен → в резерве / в резке → свободен (остаток) /
 * израсходован / выдан; «не поступил» и «отменён» — для строк поступления.
 */
export const stockUnits = pgTable(
  'stock_units',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    number: text('number').notNull(),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id),
    formatId: uuid('format_id')
      .notNull()
      .references(() => productFormats.id),
    manufacturerId: uuid('manufacturer_id')
      .notNull()
      .references(() => manufacturers.id),
    receiptId: uuid('receipt_id')
      .notNull()
      .references(() => receipts.id),
    groupId: uuid('group_id')
      .notNull()
      .references(() => receiptGroups.id),
    factoryNumber: text('factory_number'),
    /** Вес по документам, введённый главным менеджером. */
    declaredWeightKg: numeric('declared_weight_kg', { precision: 12, scale: 1 }).notNull(),
    /** Фактический вес при приёмке (С5-3). */
    initialWeightKg: numeric('initial_weight_kg', { precision: 12, scale: 1 }),
    currentWeightKg: numeric('current_weight_kg', { precision: 12, scale: 1 }).notNull().default('0'),
    costPerKgUsd: numeric('cost_per_kg_usd', { precision: 12, scale: 2 }),
    state: text('state').notNull().default('pending'),
    reservationId: uuid('reservation_id'),
    cutterId: uuid('cutter_id').references(() => users.id),
    takenAt: timestamp('taken_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('stock_units_number_key').on(t.number),
    // С5-1: один заводской номер у производителя — один рулон (отменённые и не поступившие не считаются).
    uniqueIndex('stock_units_factory_key')
      .on(t.manufacturerId, t.factoryNumber)
      .where(sql`${t.factoryNumber} is not null and ${t.state} not in ('cancelled', 'not_received')`),
    index('stock_units_group_idx').on(t.productId, t.formatId, t.state),
    index('stock_units_reservation_idx').on(t.reservationId),
    index('stock_units_receipt_idx').on(t.receiptId),
    check(
      'stock_units_state_check',
      sql`${t.state} in ('pending', 'free', 'reserved', 'cutting', 'issued', 'used_up', 'not_received', 'cancelled')`,
    ),
    check('stock_units_weight_check', sql`${t.currentWeightKg} >= 0 and ${t.declaredWeightKg} > 0`),
    check('stock_units_initial_check', sql`${t.initialWeightKg} is null or ${t.initialWeightKg} > 0`),
    // Один рулон — в одном резерве и у одного резчика; состояние и ссылки всегда согласованы.
    check('stock_units_reserved_check', sql`(${t.state} = 'reserved') = (${t.reservationId} is not null)`),
    check('stock_units_cutting_check', sql`(${t.state} = 'cutting') = (${t.cutterId} is not null)`),
    check(
      'stock_units_zero_check',
      sql`${t.state} not in ('free', 'reserved', 'cutting') or ${t.currentWeightKg} > 0`,
    ),
  ],
);

/**
 * Резерв (О-1, №47–48, №133; С5-4): конкретными рулонами (продажа целым) или весом в группе
 * «товар + формат» (заказ на листы, ТЗ 1.1, раздел 4.2). Создаёт модуль «Заказы» (Шаг 6).
 */
export const reservations = pgTable(
  'reservations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id),
    formatId: uuid('format_id')
      .notNull()
      .references(() => productFormats.id),
    /** Вес под листы; для резерва рулонами — пусто. */
    weightKg: numeric('weight_kg', { precision: 12, scale: 1 }),
    /** Номер заказа для показа на складе. */
    orderRef: text('order_ref'),
    /** Заказ, которому принадлежит резерв (Шаг 6). */
    orderId: uuid('order_id'),
    note: text('note'),
    status: text('status').notNull().default('active'),
    /** Срок резерва; пусто — без срока: заказ передан в цех (З6-6). */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    idempotencyKey: text('idempotency_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by').references(() => users.id),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    closedBy: uuid('closed_by').references(() => users.id),
    closeReason: text('close_reason'),
  },
  (t) => [
    uniqueIndex('reservations_idempotency_key').on(t.idempotencyKey),
    index('reservations_group_idx').on(t.productId, t.formatId, t.status),
    index('reservations_order_idx').on(t.orderId),
    check('reservations_kind_check', sql`${t.kind} in ('units', 'weight')`),
    check('reservations_status_check', sql`${t.status} in ('active', 'issued', 'done', 'cancelled')`),
    check('reservations_weight_check', sql`(${t.kind} = 'weight') = (${t.weightKg} is not null) and (${t.weightKg} is null or ${t.weightKg} >= 0)`),
  ],
);

/**
 * Движения — неизменяемая история каждого рулона (архитектура, п. 4.1): приход, взятие в резку,
 * остаток после резки, выдача, корректировка. weight_after — вес рулона после движения.
 */
export const stockMovements = pgTable(
  'stock_movements',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    unitId: uuid('unit_id')
      .notNull()
      .references(() => stockUnits.id),
    type: text('type').notNull(),
    deltaKg: numeric('delta_kg', { precision: 12, scale: 1 }).notNull(),
    weightAfterKg: numeric('weight_after_kg', { precision: 12, scale: 1 }).notNull(),
    reservationId: uuid('reservation_id').references(() => reservations.id),
    correctionId: uuid('correction_id'),
    reason: text('reason'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    byId: uuid('by_id').references(() => users.id),
  },
  (t) => [
    index('stock_movements_unit_idx').on(t.unitId, t.id),
    check('stock_movements_type_check', sql`${t.type} in ('receipt', 'cut_take', 'cut_return', 'issue', 'correction')`),
    check('stock_movements_after_check', sql`${t.weightAfterKg} >= 0`),
  ],
);

/** Корректировка остатка (№33, №141–142): вводит склад с причиной, подтверждает главный менеджер. */
export const stockCorrections = pgTable(
  'stock_corrections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    unitId: uuid('unit_id')
      .notNull()
      .references(() => stockUnits.id),
    /** Вес, который видел заведующий: если до подтверждения вес изменился, корректировка не применяется. */
    expectedWeightKg: numeric('expected_weight_kg', { precision: 12, scale: 1 }).notNull(),
    newWeightKg: numeric('new_weight_kg', { precision: 12, scale: 1 }).notNull(),
    reason: text('reason').notNull(),
    /**
     * Вид (Л-13): stock — складское расхождение возвращённого рулона (заказы не трогаются);
     * production — ошибка остатка, введённого резчиком, пока заказ этого рулона в работе.
     */
    kind: text('kind').notNull().default('stock'),
    /** Резка, к которой относится вид «production». */
    cutId: uuid('cut_id'),
    status: text('status').notNull().default('pending'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    requestedBy: uuid('requested_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decidedBy: uuid('decided_by').references(() => users.id),
    decisionNote: text('decision_note'),
  },
  (t) => [
    index('stock_corrections_status_idx').on(t.status),
    // Одна нерешённая корректировка на рулон.
    uniqueIndex('stock_corrections_pending_key').on(t.unitId).where(sql`${t.status} = 'pending'`),
    check('stock_corrections_status_check', sql`${t.status} in ('pending', 'confirmed', 'rejected')`),
    check('stock_corrections_weight_check', sql`${t.newWeightKg} >= 0`),
    check('stock_corrections_reason_check', sql`length(btrim(${t.reason})) >= 3`),
    check('stock_corrections_kind_check', sql`(${t.kind} = 'stock' and ${t.cutId} is null) or (${t.kind} = 'production' and ${t.cutId} is not null)`),
  ],
);
