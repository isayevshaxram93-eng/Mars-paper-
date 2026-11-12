import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  hasPermission,
  type ClientFinance,
  type ClientFinanceOrder,
  type ClientMoneyRow,
  type CreditState,
  type CancelPreview,
  type DayPayments,
  type FinanceAttention,
  type OrderMoney,
  type PayState,
  type PaymentMethod,
  type PaymentResult,
  type PaymentView,
  type RefundView,
} from '@mars/shared';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { AppError, Errors } from '../common/errors';
import type { Database } from '../db/client';
import { DB, PG_POOL } from '../db/db.tokens';
import type { Tx } from '../db/db.types';
import { SettingsService } from '../settings/settings.service';
import { refreshInvoices } from '../documents/invoice-content';

const UUID = /^[0-9a-f-]{36}$/i;
const DAY = 86_400_000;
const conflict = (m: string) => new AppError(HttpStatus.CONFLICT, 'CONFLICT', m);
const n = (v: unknown) => Number(v ?? 0);

/** Деньги одного заказа — из базы, целые сумы. */
interface MoneyRow {
  id: string;
  client_id: string;
  number: string;
  status: string;
  created_at: Date;
  credit: CreditState;
  credit_days: number | null;
  credit_by: string | null;
  due_at: Date | null;
  due: number;
  paid: number;
  issued: number;
  open_value: number;
}

/** Деньги заказов: к оплате (отменённый — 0), оплачено (зачёты), стоимость выданного и невыданного. */
const MONEY_SQL = `
  select o.id, o.client_id, o.number, o.status, o.created_at, o.credit, o.credit_days, o.credit_by, o.due_at,
         (case when o.status = 'cancelled' then 0 else o.total end)::bigint as due,
         coalesce((select sum(a.amount) from payment_allocations a where a.order_id = o.id), 0)::bigint as paid,
         coalesce((select sum(l.sum) from order_lines l where l.order_id = o.id and l.state = 'issued'), 0)::bigint as issued,
         coalesce((select sum(l.sum) from order_lines l where l.order_id = o.id and l.state = 'open'), 0)::bigint as open_value
    from orders o`;

const toRow = (r: Record<string, unknown>): MoneyRow => ({
  ...(r as unknown as MoneyRow),
  due: n(r.due),
  paid: n(r.paid),
  issued: n(r.issued),
  open_value: n(r.open_value),
  // Даты приходят строкой или объектом — в зависимости от способа запроса.
  created_at: new Date(r.created_at as string),
  due_at: r.due_at == null ? null : new Date(r.due_at as string),
});

/** Долг заказа (Ф8-1): выдано − оплачено. */
const debtOf = (o: MoneyRow) => Math.max(0, o.issued - o.paid);
/** Сколько заказ занимает в лимите (R-148, без двойного счёта): в долг — весь неоплаченный остаток, иначе — долг. */
const exposureOf = (o: MoneyRow) => (o.status === 'cancelled' ? 0 : o.credit === 'approved' ? Math.max(0, o.due - o.paid) : debtOf(o));
const overdueOf = (o: MoneyRow, now: number) => o.due_at !== null && o.due_at.getTime() < now && debtOf(o) > 0;

/**
 * Финансы (ТЗ 1.1, раздел 3.5; решения Ф8-1…Ф8-10). Все деньги клиента меняются под одним замком
 * клиента: оплаты, отмены, возвраты и пересчёт заказов идут по очереди. Порядок блокировок: строка
 * заказа (если есть) → замок денег клиента.
 */
@Injectable()
export class FinanceService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  /** Замок денег клиента до конца транзакции. */
  async lockClient(tx: Tx, clientId: string): Promise<void> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('client-money'), hashtext(${clientId}))`);
  }

  private async clientRows(tx: Tx, clientId: string): Promise<MoneyRow[]> {
    const { rows } = await tx.execute(sql`${sql.raw(MONEY_SQL)} where o.client_id = ${clientId} order by o.created_at, o.number`);
    return rows.map((r) => toRow(r as Record<string, unknown>));
  }

  /**
   * Аванс: оплаты − возвраты (подтверждённые и выплаченные) − зачтено в заказы.
   * Запрос на возврат до подтверждения аванс не уменьшает (замечание приёмки №1, п. 4);
   * возврат, исправленный обратной операцией, тоже не вычитается.
   */
  private async available(tx: Tx, clientId: string): Promise<number> {
    const { rows } = await tx.execute<{ v: string }>(sql`
      select (coalesce((select sum(amount) from payments where client_id = ${clientId} and status = 'posted'), 0)
            - coalesce((select sum(amount) from refunds where client_id = ${clientId} and status in ('approved', 'paid')), 0)
            - coalesce((select sum(amount) from payment_allocations where client_id = ${clientId}), 0))::bigint as v`);
    return n(rows[0]!.v);
  }

  /** Сумма запросов на возврат, ждущих решения. */
  private async pendingRefunds(tx: Tx, clientId: string, exceptId?: string): Promise<number> {
    const { rows } = await tx.execute<{ v: string }>(sql`
      select coalesce(sum(amount), 0)::bigint as v from refunds
       where client_id = ${clientId} and status = 'requested' ${exceptId ? sql`and id <> ${exceptId}` : sql``}`);
    return n(rows[0]!.v);
  }

  private async allocate(tx: Tx, actorId: string | null, o: MoneyRow, amount: number, reason: string) {
    await tx.execute(sql`
      insert into payment_allocations (client_id, order_id, amount, kind, reason, by_id)
      values (${o.client_id}, ${o.id}, ${amount}, ${amount > 0 ? 'apply' : 'return'}, ${reason}, ${actorId})`);
    await tx.execute(sql`
      insert into order_events (order_id, by_id, type, data)
      values (${o.id}, ${actorId}, ${amount > 0 ? 'paid' : 'money_returned'}, ${JSON.stringify({ amount: Math.abs(amount), reason })}::jsonb)`);
    o.paid += amount;
  }

  /**
   * Сведение денег клиента (Ф8-5, Ф8-9, Ф8-10):
   * 1) переплата заказа (сумма уменьшилась или заказ отменён) возвращается на счёт клиента;
   * 2) если денег на счёте меньше нуля (отменена оплата) — зачёт снимается с самых новых заказов;
   * 3) свободные деньги зачитываются в самые старые неоплаченные заказы; остаток — аванс.
   * Вызывается под замком клиента при каждом изменении денег или суммы заказа.
   */
  async settle(tx: Tx, actorId: string | null, clientId: string, reason: string): Promise<Array<{ orderNumber: string; amount: number }>> {
    await this.lockClient(tx, clientId);
    const orders = await this.clientRows(tx, clientId);
    const applied: Array<{ orderNumber: string; amount: number }> = [];
    for (const o of orders) {
      if (o.paid > o.due) await this.allocate(tx, actorId, o, -(o.paid - o.due), reason);
    }
    let free = await this.available(tx, clientId);
    for (const o of [...orders].reverse()) {
      if (free >= 0) break;
      const take = Math.min(o.paid, -free);
      if (take > 0) {
        await this.allocate(tx, actorId, o, -take, reason);
        free += take;
      }
    }
    for (const o of orders) {
      if (free <= 0) break;
      if (o.status === 'cancelled') continue;
      const need = o.due - o.paid;
      if (need <= 0) continue;
      const put = Math.min(need, free);
      await this.allocate(tx, actorId, o, put, reason);
      applied.push({ orderNumber: o.number, amount: put });
      free -= put;
    }
    return applied;
  }

  /**
   * Сведение по заказу: клиент берётся из заказа. Сумма заказа могла измениться — действующие счета
   * с этим заказом получают новую версию под тем же номером (У9-4).
   */
  async settleOrder(tx: Tx, actorId: string | null, orderId: string, reason: string): Promise<void> {
    const { rows } = await tx.execute<{ client_id: string }>(sql`select client_id from orders where id = ${orderId}`);
    if (rows[0]) await this.settle(tx, actorId, rows[0].client_id, reason);
    await refreshInvoices(tx, orderId, actorId, reason);
  }

  // ---------- Деньги заказа и лимит ----------

  private async creditTerms(tx: Tx, clientId: string): Promise<{ limit: number; days: number }> {
    const { rows } = await tx.execute<{ credit_limit: string; credit_days: number }>(sql`select credit_limit, credit_days from clients where id = ${clientId}`);
    return { limit: n(rows[0]?.credit_limit), days: rows[0]?.credit_days ?? 0 };
  }

  /**
   * Можно ли выдать ещё value сум товара заказа (Ф8-2): выдаваемое оплачено — да; заказ в долг,
   * разрешённый главным менеджером, — да; в долг в пределах лимита — если лимит не превышен и нет
   * просроченного долга (№53).
   */
  private allowed(o: MoneyRow, all: MoneyRow[], limit: number, value: number, now: number): boolean {
    if (o.issued + value <= o.paid) return true;
    if (o.credit !== 'approved') return false;
    if (o.credit_by) return true;
    const used = all.reduce((s, x) => s + exposureOf(x), 0);
    return used <= limit && !all.some((x) => overdueOf(x, now));
  }

  /**
   * Сколько не оплачено, если выдача value сум товара заказа сейчас запрещена (Ф8-2); null — выдать можно.
   * Под замком клиента, чтобы одновременная отмена оплаты не прошла мимо.
   */
  async issueBlock(tx: Tx, orderId: string, value: number): Promise<number | null> {
    const { rows: c } = await tx.execute<{ client_id: string }>(sql`select client_id from orders where id = ${orderId}`);
    const clientId = c[0]!.client_id;
    await this.lockClient(tx, clientId);
    const all = await this.clientRows(tx, clientId);
    const o = all.find((x) => x.id === orderId)!;
    const { limit } = await this.creditTerms(tx, clientId);
    return this.allowed(o, all, limit, value, Date.now()) ? null : o.issued + value - o.paid;
  }

  /** Проверка перед выдачей: под замком клиента, чтобы одновременная отмена оплаты не прошла мимо. */
  async checkIssue(tx: Tx, orderId: string, value: number): Promise<void> {
    const { rows: c } = await tx.execute<{ client_id: string }>(sql`select client_id from orders where id = ${orderId}`);
    const clientId = c[0]!.client_id;
    await this.lockClient(tx, clientId);
    const all = await this.clientRows(tx, clientId);
    const o = all.find((x) => x.id === orderId)!;
    const { limit } = await this.creditTerms(tx, clientId);
    if (!this.allowed(o, all, limit, value, Date.now())) {
      const notPaid = o.issued + value - o.paid;
      throw new AppError(HttpStatus.CONFLICT, 'NOT_PAID', `Выдача запрещена: не оплачено ${notPaid.toLocaleString('ru-RU')} сум. Нужна оплата или разрешение главного менеджера на долг.`, { fields: { notPaid: String(notPaid) } });
    }
  }

  /** После выдачи в долг — срок оплаты: дата выдачи + дни (Ф8-1, Ф8-3). */
  async afterIssue(tx: Tx, orderId: string): Promise<void> {
    const { rows } = await tx.execute<{ client_id: string; credit_days: number | null; due_at: Date | null }>(sql`
      select client_id, credit_days, due_at from orders where id = ${orderId}`);
    const o = rows[0]!;
    const all = await this.clientRows(tx, o.client_id);
    const m = all.find((x) => x.id === orderId)!;
    if (debtOf(m) > 0 && !o.due_at) {
      const days = o.credit_days ?? (await this.creditTerms(tx, o.client_id)).days;
      await tx.execute(sql`update orders set due_at = ${new Date(Date.now() + days * DAY)} where id = ${orderId}`);
    }
  }

  /**
   * Решение о продаже в долг (Ф8-3, Ф8-4, R-147, №53): в пределах лимита и без просрочки — сразу,
   * иначе — запрос главному менеджеру.
   */
  async creditFits(tx: Tx, orderId: string): Promise<{ fits: boolean; used: number; limit: number; overdue: boolean; days: number }> {
    const { rows: c } = await tx.execute<{ client_id: string }>(sql`select client_id from orders where id = ${orderId}`);
    const clientId = c[0]!.client_id;
    await this.lockClient(tx, clientId);
    const all = await this.clientRows(tx, clientId);
    const terms = await this.creditTerms(tx, clientId);
    const now = Date.now();
    const used = all.reduce((s, x) => s + (x.id === orderId ? Math.max(0, x.due - x.paid) : exposureOf(x)), 0);
    const overdue = all.some((x) => overdueOf(x, now));
    return { fits: used <= terms.limit && !overdue, used, limit: terms.limit, overdue, days: terms.days };
  }

  private money(o: MoneyRow, all: MoneyRow[], limit: number, now: number): OrderMoney {
    const debt = debtOf(o);
    const payState: PayState = debt > 0 ? 'debt' : o.paid >= o.due && o.due > 0 ? 'paid' : o.paid > 0 ? 'prepaid' : 'unpaid';
    return {
      total: o.due,
      paid: o.paid,
      left: Math.max(0, o.due - o.paid),
      issuedValue: o.issued,
      debt,
      payState,
      credit: o.credit,
      creditDays: o.credit_days,
      dueAt: o.due_at?.toISOString() ?? null,
      overdue: overdueOf(o, now),
      issueAllowed: o.open_value === 0 || this.allowed(o, all, limit, o.open_value, now),
    };
  }

  /** Деньги одного заказа (для карточки заказа и выдачи). */
  async orderMoney(orderId: string): Promise<OrderMoney> {
    return this.db.transaction(async (tx) => {
      const { rows: c } = await tx.execute<{ client_id: string }>(sql`select client_id from orders where id = ${orderId}`);
      const all = await this.clientRows(tx, c[0]!.client_id);
      const { limit } = await this.creditTerms(tx, c[0]!.client_id);
      return this.money(all.find((x) => x.id === orderId)!, all, limit, Date.now());
    });
  }

  /** Разрешена ли выдача — пачкой, для списка склада. */
  async issueAllowedMap(orderIds: string[]): Promise<Map<string, boolean>> {
    const out = new Map<string, boolean>();
    if (!orderIds.length) return out;
    const { rows: cs } = await this.pool.query(`select distinct client_id from orders where id = any($1::uuid[])`, [orderIds]);
    await this.db.transaction(async (tx) => {
      for (const c of cs) {
        const all = await this.clientRows(tx, c.client_id);
        const { limit } = await this.creditTerms(tx, c.client_id);
        for (const o of all) if (orderIds.includes(o.id)) out.set(o.id, this.money(o, all, limit, Date.now()).issueAllowed);
      }
    });
    return out;
  }

  // ---------- Доступ ----------

  private seesAll(ctx: AuthContext) {
    return (['orders.all', 'payments.cash', 'payments.bank', 'payments.card', 'payments.control', 'payments.cancel'] as const).some((p) => hasPermission(ctx.user, p));
  }

  /** Менеджер видит деньги своих клиентов и клиентов своих заказов (раздел 8). */
  private async requireClient(ctx: AuthContext, clientId: string): Promise<{ name: string }> {
    if (!UUID.test(clientId)) throw Errors.notFound();
    const { rows } = await this.pool.query(
      `select c.name, (c.responsible_manager_id = $2 or exists (select 1 from orders o where o.client_id = c.id and o.manager_id = $2)) as mine
         from clients c where c.id = $1`,
      [clientId, ctx.user.id],
    );
    if (!rows[0] || (!this.seesAll(ctx) && !(hasPermission(ctx.user, 'orders.own') && rows[0].mine))) throw Errors.notFound();
    return { name: rows[0].name };
  }

  private canReceive(ctx: AuthContext): PaymentMethod[] {
    const out: PaymentMethod[] = [];
    if (hasPermission(ctx.user, 'payments.cash')) out.push('cash');
    if (hasPermission(ctx.user, 'payments.bank')) out.push('bank');
    if (hasPermission(ctx.user, 'payments.card')) out.push('card');
    return out;
  }

  // ---------- Оплаты ----------

  private async nextNumber(tx: Tx, prefix: 'O' | 'V'): Promise<string> {
    const { rows } = await tx.execute<{ v: number }>(sql`
      insert into document_sequences (prefix, next_value) values (${prefix}, 2)
      on conflict (prefix) do update set next_value = document_sequences.next_value + 1
      returning next_value - 1 as v`);
    return `${prefix}-${String(rows[0]!.v).padStart(6, '0')}`;
  }

  private async appliedOf(number: string): Promise<Array<{ orderNumber: string; amount: number }>> {
    const { rows } = await this.pool.query(
      `select o.number, sum(a.amount)::bigint as amount from payment_allocations a join orders o on o.id = a.order_id
        where a.reason = $1 and a.kind = 'apply' group by o.number, o.created_at order by o.created_at`,
      [`Оплата ${number}`],
    );
    return rows.map((r) => ({ orderNumber: r.number, amount: n(r.amount) }));
  }

  /**
   * Приём оплаты (№18, №19, Ф8-5, Ф8-6, Ф8-9): наличные — кассир, перечисление — бухгалтер, карта — оба.
   * Деньги идут на счёт клиента и сразу зачитываются в самые старые неоплаченные заказы; остаток — аванс.
   * Повторное нажатие с тем же ключом возвращает ту же оплату.
   */
  async receive(
    ctx: AuthContext,
    input: { clientId: string; amount: number; method: PaymentMethod; note: string | null; idempotencyKey: string },
    ip: string | null,
  ): Promise<PaymentResult> {
    if (!this.canReceive(ctx).includes(input.method)) throw Errors.forbidden();
    const again = async (): Promise<PaymentResult | null> => {
      const { rows } = await this.pool.query(`select id, number, client_id from payments where idempotency_key = $1`, [input.idempotencyKey]);
      if (!rows[0]) return null;
      return { id: rows[0].id, number: rows[0].number, applied: await this.appliedOf(rows[0].number), advance: await this.advanceOf(rows[0].client_id) };
    };
    const prev = await again();
    if (prev) return prev;
    if (!UUID.test(input.clientId)) throw Errors.notFound();
    const { rows: c } = await this.pool.query(`select status from clients where id = $1`, [input.clientId]);
    if (!c[0]) throw Errors.notFound();
    try {
      return await this.db.transaction(async (tx) => {
        await this.lockClient(tx, input.clientId);
        const number = await this.nextNumber(tx, 'O');
        const { rows } = await tx.execute<{ id: string }>(sql`
          insert into payments (number, client_id, amount, method, note, received_by, idempotency_key)
          values (${number}, ${input.clientId}, ${input.amount}, ${input.method}, ${input.note}, ${ctx.user.id}, ${input.idempotencyKey}) returning id`);
        const applied = await this.settle(tx, ctx.user.id, input.clientId, `Оплата ${number}`);
        const advance = await this.available(tx, input.clientId);
        await this.audit.write(tx, {
          actorId: ctx.user.id,
          action: 'finance.payment_received',
          objectType: 'payment',
          objectId: rows[0]!.id,
          newValues: { number, client: input.clientId, amount: input.amount, method: input.method, applied, advance },
          ip,
        });
        return { id: rows[0]!.id, number, applied, advance };
      });
    } catch (err) {
      const e = err as { code?: string; cause?: { code?: string } };
      if (e?.code === '23505' || e?.cause?.code === '23505') {
        const r = await again();
        if (r) return r;
      }
      throw err;
    }
  }

  /**
   * Отмена ошибочной оплаты (№19, Ф8-7): бухгалтер или владелец, с причиной. Оплата остаётся
   * в истории; зачёт снимается с самых новых заказов.
   */
  async cancelPayment(ctx: AuthContext, id: string, reason: string, ip: string | null): Promise<void> {
    if (!UUID.test(id)) throw Errors.notFound();
    const { rows: p0 } = await this.pool.query(`select client_id from payments where id = $1`, [id]);
    if (!p0[0]) throw Errors.notFound();
    await this.db.transaction(async (tx) => {
      await this.lockClient(tx, p0[0].client_id);
      const { rows } = await tx.execute<{ number: string; status: string; amount: string }>(sql`select number, status, amount from payments where id = ${id} for update`);
      if (rows[0]!.status !== 'posted') throw conflict('Оплата уже отменена');
      const before = await this.clientRows(tx, p0[0].client_id);
      await tx.execute(sql`
        update payments set status = 'cancelled', cancelled_at = now(), cancelled_by = ${ctx.user.id}, cancel_reason = ${reason} where id = ${id}`);
      await this.settle(tx, ctx.user.id, p0[0].client_id, `Отмена оплаты ${rows[0]!.number}`);
      // Закрытый заказ остаётся «Закрыт», долг восстанавливается; ГМ и менеджер видят это в «Моих делах» (У9-9).
      const after = await this.clientRows(tx, p0[0].client_id);
      for (const o of after) {
        const was = before.find((x) => x.id === o.id)!;
        if (o.status === 'closed' && o.paid < was.paid) {
          await tx.execute(sql`
            insert into order_events (order_id, by_id, type, data)
            values (${o.id}, ${ctx.user.id}, 'payment_cancel_debt', ${JSON.stringify({ payment: rows[0]!.number, amount: was.paid - o.paid, reason })}::jsonb)`);
        }
      }
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'finance.payment_cancelled',
        objectType: 'payment',
        objectId: id,
        oldValues: { number: rows[0]!.number, amount: n(rows[0]!.amount) },
        reason,
        ip,
      });
    });
  }

  /**
   * Что сделает отмена оплаты (У9-9): та же отмена выполняется в транзакции, которая затем
   * откатывается — бухгалтер видит точный результат до подтверждения.
   */
  async cancelPreview(ctx: AuthContext, id: string): Promise<CancelPreview> {
    if (!UUID.test(id)) throw Errors.notFound();
    const { rows: p0 } = await this.pool.query(`select client_id from payments where id = $1`, [id]);
    if (!p0[0]) throw Errors.notFound();
    const ROLLBACK = new Error('preview');
    let out: CancelPreview | null = null;
    try {
      await this.db.transaction(async (tx) => {
        await this.lockClient(tx, p0[0].client_id);
        const { rows } = await tx.execute<{ number: string; status: string; amount: string }>(sql`select number, status, amount from payments where id = ${id} for update`);
        if (rows[0]!.status !== 'posted') throw conflict('Оплата уже отменена');
        const before = await this.clientRows(tx, p0[0].client_id);
        const advanceBefore = await this.available(tx, p0[0].client_id);
        await tx.execute(sql`update payments set status = 'cancelled', cancelled_at = now(), cancelled_by = ${ctx.user.id}, cancel_reason = 'preview' where id = ${id}`);
        await this.settle(tx, null, p0[0].client_id, 'preview');
        const after = await this.clientRows(tx, p0[0].client_id);
        out = {
          number: rows[0]!.number,
          amount: n(rows[0]!.amount),
          advanceBefore,
          advanceAfter: await this.available(tx, p0[0].client_id),
          orders: after
            .filter((o) => o.paid < before.find((x) => x.id === o.id)!.paid)
            .map((o) => {
              const was = before.find((x) => x.id === o.id)!;
              return { orderId: o.id, number: o.number, status: o.status, closed: o.status === 'closed', before: Math.max(0, was.due - was.paid), after: Math.max(0, o.due - o.paid) };
            }),
        };
        throw ROLLBACK;
      });
    } catch (err) {
      if (err !== ROLLBACK) throw err;
    }
    return out!;
  }

  async advanceOf(clientId: string): Promise<number> {
    return this.db.transaction((tx) => this.available(tx, clientId));
  }

  // ---------- Возвраты аванса (Р-08; замечание приёмки №1) ----------

  private tooMuch(free: number, pending: number) {
    const m =
      pending > 0
        ? `Вернуть можно не больше свободного аванса: ${free.toLocaleString('ru-RU')} сум, из них ${pending.toLocaleString('ru-RU')} сум уже в других запросах на возврат`
        : `Вернуть можно не больше аванса клиента: ${free.toLocaleString('ru-RU')} сум`;
    return new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', m, { fields: { amount: String(Math.max(0, free - pending)) } });
  }

  /**
   * Запрос возврата аванса (замечание №1; финальные доработки, docs/22): бухгалтер, менеджер или главный менеджер
   * указывает сумму, способ и причину. Любой запрос ждёт решения: свой запрос ГМ подтверждает только владелец.
   * До решения аванс не уменьшается, но сумма всех ждущих запросов не может быть больше аванса.
   */
  async requestRefund(
    ctx: AuthContext,
    input: { clientId: string; amount: number; method: PaymentMethod; reason: string; idempotencyKey: string },
    ip: string | null,
  ): Promise<{ id: string; number: string }> {
    await this.requireClient(ctx, input.clientId);
    const again = async () => {
      const { rows } = await this.pool.query(`select id, number from refunds where idempotency_key = $1`, [input.idempotencyKey]);
      return rows[0] ? { id: rows[0].id as string, number: rows[0].number as string } : null;
    };
    const prev = await again();
    if (prev) return prev;
    try {
      return await this.db.transaction(async (tx) => {
        await this.lockClient(tx, input.clientId);
        await this.settle(tx, ctx.user.id, input.clientId, 'Сверка перед возвратом');
        const free = await this.available(tx, input.clientId);
        const pending = await this.pendingRefunds(tx, input.clientId);
        if (input.amount > free - pending) throw this.tooMuch(free, pending);
        const number = await this.nextNumber(tx, 'V');
        const { rows } = await tx.execute<{ id: string }>(sql`
          insert into refunds (number, client_id, amount, method, reason, status, requested_by, idempotency_key)
          values (${number}, ${input.clientId}, ${input.amount}, ${input.method}, ${input.reason}, 'requested', ${ctx.user.id}, ${input.idempotencyKey}) returning id`);
        await this.audit.write(tx, {
          actorId: ctx.user.id,
          action: 'finance.refund_requested',
          objectType: 'refund',
          objectId: rows[0]!.id,
          newValues: { number, client: input.clientId, amount: input.amount, method: input.method, advance: free },
          reason: input.reason,
          ip,
        });
        return { id: rows[0]!.id, number };
      });
    } catch (err) {
      const e = err as { code?: string; cause?: { code?: string } };
      if (e?.code === '23505' || e?.cause?.code === '23505') {
        const r = await again();
        if (r) return r;
      }
      throw err;
    }
  }

  private async lockRefund(tx: Tx, id: string) {
    if (!UUID.test(id)) throw Errors.notFound();
    const { rows: r0 } = await tx.execute<{ client_id: string }>(sql`select client_id from refunds where id = ${id}`);
    if (!r0[0]) throw Errors.notFound();
    await this.lockClient(tx, r0[0].client_id);
    const { rows } = await tx.execute<{ id: string; number: string; client_id: string; amount: string; status: string; method: PaymentMethod | null; requested_by: string | null; decided_by: string | null; paid_at: Date | null }>(sql`
      select id, number, client_id, amount, status, method, requested_by, decided_by, paid_at from refunds where id = ${id} for update`);
    return rows[0]!;
  }

  /**
   * Решение по запросу (главный менеджер или владелец). Под замком клиента и строки возврата:
   * повторное или одновременное подтверждение получает «Запрос уже рассмотрен» — двойного списания нет.
   * Подтверждение уменьшает аванс; если аванса уже не хватает (например, он ушёл в новый заказ), подтвердить нельзя.
   */
  async decideRefund(ctx: AuthContext, id: string, approve: boolean, note: string | null, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const r = await this.lockRefund(tx, id);
      if (r.status === 'cancelled') throw conflict('Запрос отменён');
      if (r.status !== 'requested') throw conflict('Запрос уже рассмотрен');
      // Запрет самоподтверждения (docs/22, п. 4): свой запрос главного менеджера решает только владелец;
      // отозвать его ГМ может кнопкой «Отменить запрос» (docs/23, п. 4). Владелец свой запрос одобряет сам (docs/23, п. 5).
      if (r.requested_by === ctx.user.id && ctx.user.role !== 'owner') {
        throw new AppError(
          HttpStatus.FORBIDDEN,
          'FORBIDDEN',
          approve ? 'Свой запрос на возврат подтвердить нельзя: его подтверждает владелец' : 'Свой запрос отклонить нельзя — отмените его с указанием причины',
        );
      }
      // Причина отказа обязательна (docs/22, п. 6).
      if (!approve && (note ?? '').trim().length < 3) {
        throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Укажите причину отказа', { fields: { note: 'required' } });
      }
      let before: number | null = null;
      if (approve) {
        await this.settle(tx, ctx.user.id, r.client_id, 'Сверка перед возвратом');
        before = await this.available(tx, r.client_id);
        if (n(r.amount) > before) throw this.tooMuch(before, 0);
      }
      await tx.execute(sql`
        update refunds set status = ${approve ? 'approved' : 'rejected'}, decided_by = ${ctx.user.id}, decided_at = now(), decision_note = ${note} where id = ${id}`);
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'finance.refund_decided',
        objectType: 'refund',
        objectId: id,
        newValues: { number: r.number, amount: n(r.amount), approve, ...(before === null ? {} : { advanceBefore: before, advanceAfter: before - n(r.amount) }) },
        reason: note ?? undefined,
        ip,
      });
    });
  }

  /**
   * Выплата подтверждённого возврата тем способом, что указан в запросе: наличные — кассир,
   * перечисление — бухгалтер, карта — оба. У старых запросов без способа способ выбирается при выплате.
   */
  async payRefund(ctx: AuthContext, id: string, method: PaymentMethod | null, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const r = await this.lockRefund(tx, id);
      const m = r.method ?? method;
      if (!m || !this.canReceive(ctx).includes(m)) throw Errors.forbidden();
      if (r.status !== 'approved') {
        throw conflict(r.status === 'paid' ? 'Возврат уже выплачен' : r.status === 'cancelled' ? 'Запрос отменён — выплатить нельзя' : 'Возврат не подтверждён');
      }
      // Кто сам создал и сам одобрил запрос (владелец), тот выплату не отмечает (docs/23, п. 5).
      if (r.requested_by === ctx.user.id && r.decided_by === ctx.user.id) {
        throw new AppError(HttpStatus.FORBIDDEN, 'FORBIDDEN', 'Выплату по собственному запросу отмечает другой сотрудник: кассир или бухгалтер');
      }
      await tx.execute(sql`update refunds set status = 'paid', method = ${m}, paid_by = ${ctx.user.id}, paid_at = now() where id = ${id}`);
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'finance.refund_paid', objectType: 'refund', objectId: id, newValues: { number: r.number, amount: n(r.amount), method: m }, ip });
    });
  }

  /**
   * Отмена своего запроса главным менеджером (docs/23, п. 4): только до решения, только автором запроса,
   * с обязательной причиной. Деньги не двигались (запрос аванс не уменьшал). Отменённый запрос нельзя
   * одобрить или выплатить; кто, когда и почему отменил — в истории возврата и в журнале.
   */
  async cancelRefund(ctx: AuthContext, id: string, reason: string, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const r = await this.lockRefund(tx, id);
      if (r.requested_by !== ctx.user.id || ctx.user.role !== 'chief_manager') {
        throw new AppError(HttpStatus.FORBIDDEN, 'FORBIDDEN', 'Отменить можно только свой запрос главного менеджера');
      }
      if (r.status === 'cancelled') throw conflict('Запрос уже отменён');
      if (r.status !== 'requested') throw conflict('Запрос уже рассмотрен — отменить его можно только по правилам отмены подтверждённого возврата');
      await tx.execute(sql`
        update refunds set status = 'cancelled', decided_by = ${ctx.user.id}, decided_at = now(), decision_note = ${reason} where id = ${id}`);
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'finance.refund_cancelled',
        objectType: 'refund',
        objectId: id,
        oldValues: { number: r.number, amount: n(r.amount), status: 'requested' },
        newValues: { status: 'cancelled' },
        reason,
        ip,
      });
    });
  }

  /**
   * Исправление ошибочного возврата обратной операцией (замечание приёмки №1, п. 14): только подтверждённый
   * или выплаченный возврат, с обязательной причиной. Запись возврата не удаляется и не переписывается —
   * получает отметку «Исправлен» (кто, когда, почему); деньги снова на счёте клиента и по Ф8-10 сначала
   * гасят долги, остаток — аванс. Делают те, кто подтверждает возвраты (ГМ и владелец).
   */
  async reverseRefund(ctx: AuthContext, id: string, reason: string, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const r = await this.lockRefund(tx, id);
      if (r.status === 'reversed') throw conflict('Возврат уже исправлен');
      if (r.status !== 'approved' && r.status !== 'paid') throw conflict('Исправить можно только подтверждённый или выплаченный возврат');
      const before = await this.available(tx, r.client_id);
      await tx.execute(sql`update refunds set status = 'reversed', reversed_by = ${ctx.user.id}, reversed_at = now(), reverse_reason = ${reason} where id = ${id}`);
      const applied = await this.settle(tx, ctx.user.id, r.client_id, `Исправление возврата ${r.number}`);
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'finance.refund_reversed',
        objectType: 'refund',
        objectId: id,
        oldValues: { number: r.number, amount: n(r.amount), status: r.status, advance: before },
        newValues: { status: 'reversed', paidBefore: r.paid_at !== null, applied, advance: await this.available(tx, r.client_id) },
        reason,
        ip,
      });
    });
  }

  // ---------- Лимит (Ф8-3, Ф8-4, К3-6) ----------

  async setCredit(ctx: AuthContext, clientId: string, limit: number, days: number, ip: string | null): Promise<void> {
    if (!UUID.test(clientId)) throw Errors.notFound();
    await this.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ credit_limit: string; credit_days: number }>(sql`select credit_limit, credit_days from clients where id = ${clientId} for update`);
      if (!rows[0]) throw Errors.notFound();
      await tx.execute(sql`update clients set credit_limit = ${limit}, credit_days = ${days}, updated_at = now() where id = ${clientId}`);
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'finance.credit_set',
        objectType: 'client',
        objectId: clientId,
        oldValues: { limit: n(rows[0].credit_limit), days: rows[0].credit_days },
        newValues: { limit, days },
        ip,
      });
    });
  }

  // ---------- Чтение ----------

  private paymentView = (r: Record<string, unknown>, applied: Array<{ orderNumber: string; amount: number }> = []): PaymentView => ({
    id: r.id as string,
    number: r.number as string,
    clientId: r.client_id as string,
    clientName: r.client as string,
    amount: n(r.amount),
    method: r.method as PaymentMethod,
    note: (r.note as string) ?? null,
    status: r.status as 'posted' | 'cancelled',
    receivedAt: (r.received_at as Date).toISOString(),
    receivedBy: (r.received_name as string) ?? null,
    cancelReason: (r.cancel_reason as string) ?? null,
    cancelledBy: (r.cancelled_name as string) ?? null,
    applied,
  });

  private refundView = (r: Record<string, unknown>): RefundView => ({
    id: r.id as string,
    number: r.number as string,
    clientId: r.client_id as string,
    clientName: r.client as string,
    amount: n(r.amount),
    reason: r.reason as string,
    status: r.status as RefundView['status'],
    method: (r.method as PaymentMethod) ?? null,
    requestedAt: (r.requested_at as Date).toISOString(),
    requestedBy: (r.requested_name as string) ?? null,
    requestedById: (r.requested_by as string) ?? null,
    decidedBy: (r.decided_name as string) ?? null,
    decidedById: (r.decided_by as string) ?? null,
    decisionNote: (r.decision_note as string) ?? null,
    paidBy: (r.paid_name as string) ?? null,
    paidAt: (r.paid_at as Date | null)?.toISOString() ?? null,
    decidedAt: (r.decided_at as Date | null)?.toISOString() ?? null,
    reversedAt: (r.reversed_at as Date | null)?.toISOString() ?? null,
    reversedBy: (r.reversed_name as string) ?? null,
    reverseReason: (r.reverse_reason as string) ?? null,
  });

  private PAY_SELECT = `select p.*, c.name as client, u.full_name as received_name, x.full_name as cancelled_name
      from payments p join clients c on c.id = p.client_id left join users u on u.id = p.received_by left join users x on x.id = p.cancelled_by`;
  private REFUND_SELECT = `select r.*, c.name as client, q.full_name as requested_name, d.full_name as decided_name, y.full_name as paid_name, z.full_name as reversed_name
      from refunds r join clients c on c.id = r.client_id left join users q on q.id = r.requested_by
      left join users d on d.id = r.decided_by left join users y on y.id = r.paid_by left join users z on z.id = r.reversed_by`;

  async clientFinance(ctx: AuthContext, clientId: string): Promise<ClientFinance> {
    const c = await this.requireClient(ctx, clientId);
    const now = Date.now();
    const { all, terms, advance, totals } = await this.db.transaction(async (tx) => ({
      all: await this.clientRows(tx, clientId),
      terms: await this.creditTerms(tx, clientId),
      advance: await this.available(tx, clientId),
      // Показатели (замечания №5 и №8): получено − зачтено − ожидает выплаты − выплачено = свободный аванс.
      totals: (
        await tx.execute<{ received: string; applied: string; to_pay: string; refunded: string; pending: string }>(sql`
          select coalesce((select sum(amount) from payments where client_id = ${clientId} and status = 'posted'), 0)::bigint as received,
                 coalesce((select sum(amount) from payment_allocations where client_id = ${clientId}), 0)::bigint as applied,
                 coalesce((select sum(amount) from refunds where client_id = ${clientId} and status = 'approved'), 0)::bigint as to_pay,
                 coalesce((select sum(amount) from refunds where client_id = ${clientId} and status = 'paid'), 0)::bigint as refunded,
                 coalesce((select sum(amount) from refunds where client_id = ${clientId} and status = 'requested'), 0)::bigint as pending`)
      ).rows[0]!,
    }));
    const { rows: pays } = await this.pool.query(`${this.PAY_SELECT} where p.client_id = $1 order by p.received_at desc limit 50`, [clientId]);
    const { rows: refs } = await this.pool.query(`${this.REFUND_SELECT} where r.client_id = $1 order by r.requested_at desc limit 50`, [clientId]);
    const orders: ClientFinanceOrder[] = all
      .filter((o) => o.status !== 'cancelled' || o.paid !== 0)
      .map((o) => ({ id: o.id, number: o.number, status: o.status, createdAt: o.created_at.toISOString(), ...this.money(o, all, terms.limit, now) }))
      .reverse();
    const payments = await Promise.all(pays.map(async (p) => this.paymentView(p, await this.appliedOf(p.number))));
    return {
      clientId,
      clientName: c.name,
      creditLimit: terms.limit,
      creditDays: terms.days,
      creditUsed: all.reduce((s, o) => s + exposureOf(o), 0),
      debt: all.reduce((s, o) => s + debtOf(o), 0),
      overdueDebt: all.filter((o) => overdueOf(o, now)).reduce((s, o) => s + debtOf(o), 0),
      unpaid: all.filter((o) => o.status !== 'cancelled').reduce((s, o) => s + Math.max(0, o.due - o.paid), 0),
      advance,
      // Все проведённые оплаты клиента (раньше считалось по 50 последним в истории).
      paidTotal: n(totals.received),
      appliedTotal: n(totals.applied),
      refundsToPayTotal: n(totals.to_pay),
      refundedTotal: n(totals.refunded),
      refundsPending: n(totals.pending),
      orders,
      payments,
      refunds: refs.map(this.refundView),
      can: {
        receive: this.canReceive(ctx),
        setCredit: hasPermission(ctx.user, 'credit.manage'),
        requestRefund: hasPermission(ctx.user, 'refunds.request'),
        decideRefund: hasPermission(ctx.user, 'refunds.approve'),
        reverseRefund: hasPermission(ctx.user, 'refunds.approve'),
      },
    };
  }

  /** Поиск клиента для кассы: название или телефон; долг, к оплате, аванс. */
  async searchClients(ctx: AuthContext, q: string): Promise<ClientMoneyRow[]> {
    if (!this.seesAll(ctx)) throw Errors.forbidden();
    const s = `%${q.trim().toLowerCase().replace(/[\\%_]/g, '')}%`;
    const digits = q.replace(/\D/g, '');
    const { rows } = await this.pool.query(
      `select c.id, c.name, c.phone from clients c where c.status = 'active'
          and (lower(c.name) like $1 or c.name_norm like $1 or ($2 <> '' and regexp_replace(c.phone, '\\D', '', 'g') like '%' || $2 || '%'))
        order by c.name limit 30`,
      [s, digits.length >= 3 ? digits : ''],
    );
    const now = Date.now();
    return this.db.transaction(async (tx) =>
      Promise.all(
        rows.map(async (r) => {
          const all = await this.clientRows(tx, r.id);
          return {
            id: r.id,
            name: r.name,
            phone: r.phone,
            debt: all.reduce((x, o) => x + debtOf(o), 0),
            unpaid: all.filter((o) => o.status !== 'cancelled').reduce((x, o) => x + Math.max(0, o.due - o.paid), 0),
            advance: await this.available(tx, r.id),
            overdue: all.some((o) => overdueOf(o, now)),
          };
        }),
      ),
    );
  }

  /** Оплаты за день: всего и по способам (отменённые не считаются). */
  async day(ctx: AuthContext, day: string): Promise<DayPayments> {
    if (!this.seesAll(ctx)) throw Errors.forbidden();
    const { rows } = await this.pool.query(
      `${this.PAY_SELECT} where p.received_at >= $1::date and p.received_at < $1::date + 1 order by p.received_at desc limit 500`,
      [day],
    );
    const items = await Promise.all(rows.map(async (p) => this.paymentView(p, await this.appliedOf(p.number))));
    const posted = items.filter((p) => p.status === 'posted');
    const by = (m: PaymentMethod) => posted.filter((p) => p.method === m).reduce((s, p) => s + p.amount, 0);
    return { day, total: posted.reduce((s, p) => s + p.amount, 0), byMethod: { cash: by('cash'), bank: by('bank'), card: by('card') }, items };
  }

  async refunds(ctx: AuthContext, status: 'open' | 'done'): Promise<RefundView[]> {
    if (!this.seesAll(ctx) && !hasPermission(ctx.user, 'refunds.approve')) throw Errors.forbidden();
    const { rows } = await this.pool.query(
      `${this.REFUND_SELECT} where ${status === 'open' ? `r.status in ('requested', 'approved')` : `r.status in ('rejected', 'paid', 'reversed', 'cancelled')`} order by r.requested_at desc limit 200`,
    );
    return rows.map(this.refundView);
  }

  /** «Мои дела» по деньгам (№19, №53, №54, R-145, R-151). */
  async attention(ctx: AuthContext): Promise<FinanceAttention> {
    const out: FinanceAttention = { creditRequests: [], refundRequests: [], refundsToPay: [], overdue: [], dueSoon: [], receivedToday: { count: 0, total: 0 }, restored: [] };
    const decide = hasPermission(ctx.user, 'approvals.decide');
    const now = Date.now();
    if (decide) {
      const { rows } = await this.pool.query(
        `select o.id, o.number, o.client_id, c.name as client from order_requests q join orders o on o.id = q.order_id join clients c on c.id = o.client_id
          where q.kind = 'credit' and q.status = 'pending' order by q.requested_at`,
      );
      await this.db.transaction(async (tx) => {
        for (const r of rows) {
          const all = await this.clientRows(tx, r.client_id);
          const terms = await this.creditTerms(tx, r.client_id);
          const o = all.find((x) => x.id === r.id)!;
          out.creditRequests.push({
            orderId: r.id,
            number: r.number,
            clientName: r.client,
            left: Math.max(0, o.due - o.paid),
            creditUsed: all.reduce((s, x) => s + exposureOf(x), 0),
            creditLimit: terms.limit,
            overdue: all.some((x) => overdueOf(x, now)),
          });
        }
      });
    }
    if (hasPermission(ctx.user, 'refunds.approve')) {
      const { rows } = await this.pool.query(`${this.REFUND_SELECT} where r.status = 'requested' order by r.requested_at`);
      out.refundRequests = rows.map(this.refundView);
    }
    if (hasPermission(ctx.user, 'refunds.payout')) {
      // Каждому — возвраты тем способом, которым он выплачивает (наличные — кассир, перечисление — бухгалтер, карта — оба).
      const { rows } = await this.pool.query(`${this.REFUND_SELECT} where r.status = 'approved' and (r.method is null or r.method = any($1::text[])) order by r.decided_at`, [
        this.canReceive(ctx),
      ]);
      out.refundsToPay = rows.map(this.refundView);
    }
    // Сроки долгов: главный менеджер — просроченные всех; менеджер — свои за N дней (настройка), за 1 день, в день срока и после (№54, R-151).
    const own = !hasPermission(ctx.user, 'orders.all') && hasPermission(ctx.user, 'orders.own');
    if (decide || own) {
      const { rows } = await this.pool.query(
        `${MONEY_SQL} where o.due_at is not null and o.status <> 'cancelled'
           ${own ? 'and (o.manager_id = $1 or exists (select 1 from clients c where c.id = o.client_id and c.responsible_manager_id = $1))' : ''}
          order by o.due_at limit 300`,
        own ? [ctx.user.id] : [],
      );
      // Срок предупреждения менеджера — из настроек (У9-17), по умолчанию за 3 дня.
      const soon = (await this.settings.current()).paymentReminderDays * DAY;
      const names = new Map<string, string>();
      const { rows: cn } = await this.pool.query(`select id, name from clients where id = any($1::uuid[])`, [[...new Set(rows.map((r) => r.client_id))]]);
      for (const c of cn) names.set(c.id, c.name);
      for (const r0 of rows) {
        const r = toRow(r0);
        const debt = debtOf(r);
        if (debt <= 0) continue;
        const item = { orderId: r.id, number: r.number, clientName: names.get(r.client_id) ?? '', debt, dueAt: r.due_at!.toISOString() };
        if (r.due_at!.getTime() < now) out.overdue.push(item);
        else if (own && r.due_at!.getTime() - now <= soon) out.dueSoon.push(item);
      }
    }
    // Отмена оплаты вернула долг по закрытому заказу (У9-9): ГМ — все, менеджер — свои; за 14 дней.
    if (decide || own) {
      const { rows } = await this.pool.query(
        `select e.order_id, e.at, e.data, o.number, c.name as client from order_events e join orders o on o.id = e.order_id join clients c on c.id = o.client_id
          where e.type = 'payment_cancel_debt' and e.at > now() - interval '14 days'
            ${own ? 'and (o.manager_id = $1 or c.responsible_manager_id = $1)' : ''}
          order by e.at desc limit 50`,
        own ? [ctx.user.id] : [],
      );
      out.restored = rows.map((r) => ({ orderId: r.order_id, number: r.number, clientName: r.client, amount: n(r.data.amount), payment: r.data.payment, at: r.at.toISOString() }));
    }
    if (decide) {
      const { rows } = await this.pool.query(
        `select count(*)::int as n, coalesce(sum(amount), 0)::bigint as s from payments where status = 'posted' and received_at >= current_date`,
      );
      out.receivedToday = { count: rows[0].n, total: n(rows[0].s) };
    }
    return out;
  }
}
