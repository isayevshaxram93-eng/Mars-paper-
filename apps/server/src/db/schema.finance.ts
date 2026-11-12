import { sql } from 'drizzle-orm';
import { bigint, bigserial, check, index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { clients } from './schema.clients';
import { orders } from './schema.orders';
import { users } from './schema';

// ======================= Финансы (Шаг 8) =======================
// ТЗ 1.1, раздел 3.5; решения Ф8-1…Ф8-10 (docs/16). Суммы — целые сумы (Ц4-2).
// Оплаты и зачёты не удаляются и не переписываются: отмена — отдельной отметкой с причиной.

/** Оплата клиента (№18, №19): поступает на счёт клиента и сама зачитывается в самые старые заказы (Ф8-5, Ф8-9). */
export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** O-000001 — сквозная нумерация. */
    number: text('number').notNull(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    amount: bigint('amount', { mode: 'number' }).notNull(),
    method: text('method').notNull(),
    note: text('note'),
    status: text('status').notNull().default('posted'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    receivedBy: uuid('received_by')
      .notNull()
      .references(() => users.id),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelledBy: uuid('cancelled_by').references(() => users.id),
    cancelReason: text('cancel_reason'),
    idempotencyKey: text('idempotency_key'),
  },
  (t) => [
    uniqueIndex('payments_number_key').on(t.number),
    uniqueIndex('payments_idempotency_key').on(t.idempotencyKey),
    index('payments_client_idx').on(t.clientId, t.receivedAt),
    index('payments_received_idx').on(t.receivedAt),
    check('payments_amount_check', sql`${t.amount} > 0`),
    check('payments_method_check', sql`${t.method} in ('cash', 'bank', 'card')`),
    check('payments_status_check', sql`${t.status} in ('posted', 'cancelled') and (${t.status} = 'cancelled') = (${t.cancelReason} is not null)`),
  ],
);

/**
 * Зачёт денег клиента в заказ (Ф8-5, Ф8-9, Ф8-10): «apply» — деньги пошли в заказ (+),
 * «return» — переплата заказа или отменённая оплата вернулась на счёт клиента (−).
 * Оплачено по заказу = сумма зачётов. Только добавляется.
 */
export const paymentAllocations = pgTable(
  'payment_allocations',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    amount: bigint('amount', { mode: 'number' }).notNull(),
    kind: text('kind').notNull(),
    reason: text('reason').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    byId: uuid('by_id').references(() => users.id),
  },
  (t) => [
    index('payment_allocations_order_idx').on(t.orderId),
    index('payment_allocations_client_idx').on(t.clientId, t.id),
    check('payment_allocations_check', sql`(${t.kind} = 'apply' and ${t.amount} > 0) or (${t.kind} = 'return' and ${t.amount} < 0)`),
  ],
);

/**
 * Возврат аванса клиенту (Р-08; замечание приёмки №1): запрос менеджера или бухгалтера (сумма, способ, причина) →
 * решение ГМ или владельца (только после него аванс уменьшается) → выплата кассира или бухгалтера.
 * Ошибочный возврат исправляется обратной операцией (reversed) — запись и её история остаются.
 */
export const refunds = pgTable(
  'refunds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    number: text('number').notNull(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    amount: bigint('amount', { mode: 'number' }).notNull(),
    reason: text('reason').notNull(),
    status: text('status').notNull().default('requested'),
    method: text('method'),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    requestedBy: uuid('requested_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decidedBy: uuid('decided_by').references(() => users.id),
    decisionNote: text('decision_note'),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    paidBy: uuid('paid_by').references(() => users.id),
    reversedAt: timestamp('reversed_at', { withTimezone: true }),
    reversedBy: uuid('reversed_by').references(() => users.id),
    reverseReason: text('reverse_reason'),
    idempotencyKey: text('idempotency_key'),
  },
  (t) => [
    uniqueIndex('refunds_number_key').on(t.number),
    uniqueIndex('refunds_idempotency_key').on(t.idempotencyKey),
    index('refunds_client_idx').on(t.clientId),
    index('refunds_status_idx').on(t.status),
    check('refunds_amount_check', sql`${t.amount} > 0`),
    check(
      'refunds_status_check',
      sql`${t.status} in ('requested', 'approved', 'rejected', 'paid', 'reversed', 'cancelled') and (${t.status} <> 'paid' or ${t.method} is not null) and (${t.status} = 'reversed') = (${t.reverseReason} is not null) and (${t.status} <> 'cancelled' or (${t.decisionNote} is not null and ${t.decidedBy} = ${t.requestedBy}))`,
    ),
    check('refunds_method_check', sql`${t.method} is null or ${t.method} in ('cash', 'bank', 'card')`),
  ],
);
