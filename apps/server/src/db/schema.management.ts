import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, check, index, integer, jsonb, numeric, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { clientContacts, clientDrivers, clients } from './schema.clients';
import { orderLines, orders } from './schema.orders';
import { users } from './schema';

// ======================= Управление (Шаг 9) =======================
// Решения У9-1…У9-26 (docs/18). Документы не удаляются; история только дополняется.

/**
 * Временный заместитель заведующего складом (№22, R-014, У9-23, У9-25): назначает владелец,
 * права склада действуют только с starts_at до ends_at и отключаются сами.
 */
export const delegations = pgTable(
  'delegations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    note: text('note'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: uuid('revoked_by').references(() => users.id),
    revokeReason: text('revoke_reason'),
  },
  (t) => [
    index('delegations_user_idx').on(t.userId, t.endsAt),
    check('delegations_period_check', sql`${t.endsAt} > ${t.startsAt}`),
    check('delegations_revoke_check', sql`(${t.revokedAt} is null) = (${t.revokeReason} is null)`),
  ],
);

/**
 * Накладная (У9-5…У9-7, У9-18…У9-21): оформляет менеджер (ГМ, владелец), склад подтверждает «Выдано»
 * с отметкой «Подписанный экземпляр получен». Товар списывается только при «Выдано».
 */
export const waybills = pgTable(
  'waybills',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** N-000001 (R-168): присваивается при оформлении, отменённая сохраняет номер. */
    number: text('number').notNull(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    status: text('status').notNull().default('draft'),
    driverId: uuid('driver_id').references(() => clientDrivers.id),
    driverName: text('driver_name').notNull(),
    driverPhone: text('driver_phone').notNull(),
    driverPlate: text('driver_plate').notNull(),
    note: text('note'),
    /** Реквизиты компании на момент оформления (У9-17). */
    requisites: jsonb('requisites').notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    idempotencyKey: text('idempotency_key'),
    returnedKind: text('returned_kind'),
    returnedNote: text('returned_note'),
    returnedBy: uuid('returned_by').references(() => users.id),
    returnedAt: timestamp('returned_at', { withTimezone: true }),
    cancelledBy: uuid('cancelled_by').references(() => users.id),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelReason: text('cancel_reason'),
    issuedBy: uuid('issued_by').references(() => users.id),
    issuedAt: timestamp('issued_at', { withTimezone: true }),
    /** «Подписанный экземпляр получен» (У9-6): ставится в окне «Выдано». */
    signedCopy: boolean('signed_copy').notNull().default(false),
    /** Последняя неудачная попытка «Выдано»: какой заказ и почему (У9-18). */
    blockedAt: timestamp('blocked_at', { withTimezone: true }),
    blockedInfo: jsonb('blocked_info'),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    uniqueIndex('waybills_number_key').on(t.number),
    uniqueIndex('waybills_idempotency_key').on(t.idempotencyKey),
    index('waybills_client_idx').on(t.clientId, t.createdAt),
    index('waybills_status_idx').on(t.status),
    check('waybills_status_check', sql`${t.status} in ('draft', 'returned', 'issued', 'cancelled')`),
    check('waybills_returned_check', sql`${t.returnedKind} is null or ${t.returnedKind} in ('no_goods', 'damaged', 'wrong_goods', 'other')`),
    check(
      'waybills_issued_check',
      sql`${t.status} <> 'issued' or (${t.signedCopy} and ${t.issuedBy} is not null and ${t.issuedAt} is not null and ${t.issuedBy} <> ${t.createdBy})`,
    ),
    check('waybills_cancel_check', sql`(${t.status} = 'cancelled') = (${t.cancelReason} is not null)`),
    check('waybills_driver_check', sql`length(btrim(${t.driverName})) between 1 and 200 and ${t.driverPhone} ~ '^[0-9]{9,15}$' and length(btrim(${t.driverPlate})) between 2 and 20`),
  ],
);

/** Позиции накладной — снимок на момент оформления; позиция заказа в одной действующей накладной. */
export const waybillLines = pgTable(
  'waybill_lines',
  {
    waybillId: uuid('waybill_id')
      .notNull()
      .references(() => waybills.id),
    lineId: uuid('line_id')
      .notNull()
      .references(() => orderLines.id),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    position: integer('position').notNull(),
    label: text('label').notNull(),
    format: text('format').notNull(),
    /** Рулоны или пачки: номера и вес каждого. */
    units: jsonb('units').notNull(),
    weightKg: numeric('weight_kg', { precision: 14, scale: 3 }),
    sheets: integer('sheets'),
    packs: integer('packs'),
    priceUnit: text('price_unit').notNull(),
    price: bigint('price', { mode: 'number' }).notNull(),
    sum: bigint('sum', { mode: 'number' }).notNull(),
    /** false — накладная отменена, позицию можно оформить в новой. */
    active: boolean('active').notNull().default(true),
  },
  (t) => [
    primaryKey({ columns: [t.waybillId, t.lineId] }),
    uniqueIndex('waybill_lines_active_key').on(t.lineId).where(sql`${t.active}`),
    index('waybill_lines_order_idx').on(t.orderId),
  ],
);

/** Корректировка данных выданной накладной (У9-7): N-000045-K1, подтверждает главный менеджер. */
export const waybillCorrections = pgTable(
  'waybill_corrections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    waybillId: uuid('waybill_id')
      .notNull()
      .references(() => waybills.id),
    seq: integer('seq').notNull(),
    number: text('number').notNull(),
    oldValues: jsonb('old_values').notNull(),
    newValues: jsonb('new_values').notNull(),
    reason: text('reason').notNull(),
    status: text('status').notNull().default('pending'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    decidedBy: uuid('decided_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionNote: text('decision_note'),
  },
  (t) => [
    uniqueIndex('waybill_corrections_seq_key').on(t.waybillId, t.seq),
    uniqueIndex('waybill_corrections_number_key').on(t.number),
    uniqueIndex('waybill_corrections_pending_key').on(t.waybillId).where(sql`${t.status} = 'pending'`),
    check('waybill_corrections_status_check', sql`${t.status} in ('pending', 'approved', 'rejected')`),
  ],
);

/**
 * Счёт на оплату (У9-2…У9-4, У9-24): S-2026-0001, нумерация с 1 января заново. Один или несколько
 * заказов одного клиента; заказ может быть в нескольких счетах. Счёт не создаёт долга.
 */
export const invoices = pgTable(
  'invoices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    number: text('number').notNull(),
    year: integer('year').notNull(),
    seq: integer('seq').notNull(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    status: text('status').notNull().default('active'),
    requisites: jsonb('requisites').notNull(),
    /** Текущая версия документа (У9-4). */
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    idempotencyKey: text('idempotency_key'),
    cancelledBy: uuid('cancelled_by').references(() => users.id),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelReason: text('cancel_reason'),
  },
  (t) => [
    uniqueIndex('invoices_number_key').on(t.number),
    uniqueIndex('invoices_year_seq_key').on(t.year, t.seq),
    uniqueIndex('invoices_idempotency_key').on(t.idempotencyKey),
    index('invoices_client_idx').on(t.clientId, t.createdAt),
    check('invoices_status_check', sql`${t.status} in ('active', 'cancelled')`),
    check('invoices_cancel_check', sql`(${t.status} = 'cancelled') = (${t.cancelReason} is not null)`),
  ],
);

export const invoiceOrders = pgTable(
  'invoice_orders',
  {
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => invoices.id),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    position: integer('position').notNull(),
  },
  (t) => [primaryKey({ columns: [t.invoiceId, t.orderId] }), index('invoice_orders_order_idx').on(t.orderId)],
);

/** Версии счёта (У9-4): содержимое и итог; прежние версии не меняются. */
export const invoiceVersions = pgTable(
  'invoice_versions',
  {
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => invoices.id),
    version: integer('version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    reason: text('reason').notNull(),
    total: bigint('total', { mode: 'number' }).notNull(),
    content: jsonb('content').notNull(),
  },
  (t) => [primaryKey({ columns: [t.invoiceId, t.version] })],
);

/** Напоминание в WhatsApp (У9-14…У9-16): фиксируется «Напоминание открыто», не «отправлено». */
export const clientReminders = pgTable(
  'client_reminders',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    byId: uuid('by_id')
      .notNull()
      .references(() => users.id),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    contactId: uuid('contact_id').references(() => clientContacts.id),
    phone: text('phone').notNull(),
    locale: text('locale').notNull(),
    text: text('text').notNull(),
    debt: bigint('debt', { mode: 'number' }).notNull(),
    status: text('status').notNull().default('opened'),
  },
  (t) => [index('client_reminders_client_idx').on(t.clientId, t.at), check('client_reminders_status_check', sql`${t.status} = 'opened'`)],
);

/** Резервные копии (№40, У9-23): автоматически каждые 6 часов и вручную владельцем. */
export const backups = pgTable(
  'backups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('running'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    byId: uuid('by_id').references(() => users.id),
    file: text('file'),
    bytes: bigint('bytes', { mode: 'number' }),
    sha256: text('sha256'),
    error: text('error'),
    mirrorStatus: text('mirror_status').notNull().default('none'),
    mirrorPath: text('mirror_path'),
    mirrorError: text('mirror_error'),
    verifyStatus: text('verify_status').notNull().default('none'),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    verifyError: text('verify_error'),
  },
  (t) => [
    index('backups_started_idx').on(t.startedAt),
    check('backups_kind_check', sql`${t.kind} in ('auto', 'manual')`),
    check('backups_status_check', sql`${t.status} in ('running', 'ok', 'failed')`),
    check('backups_mirror_check', sql`${t.mirrorStatus} in ('none', 'ok', 'failed')`),
    check('backups_verify_check', sql`${t.verifyStatus} in ('none', 'running', 'ok', 'failed')`),
  ],
);
