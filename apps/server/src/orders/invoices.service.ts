import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { hasPermission, missingRequisites, type InvoiceContent, type InvoiceCreated, type InvoiceRow, type InvoiceView, type Requisites } from '@mars/shared';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { AppError, Errors } from '../common/errors';
import type { Database } from '../db/client';
import { DB, PG_POOL } from '../db/db.tokens';
import { invoiceContent } from '../documents/invoice-content';
import { PdfService } from '../documents/pdf.service';
import { assertRequisites, invoiceHtml, type DocLang } from '../documents/templates';
import { FinanceService } from '../finance/finance.service';
import { SettingsService } from '../settings/settings.service';
import { OrdersService } from './orders.service';

const UUID = /^[0-9a-f-]{36}$/i;
const conflict = (m: string) => new AppError(HttpStatus.CONFLICT, 'CONFLICT', m);

/**
 * Счета на оплату (В-26, У9-2…У9-4, У9-24). Номер S-2026-0001: год — по дате выставления в Ташкенте,
 * с 1 января нумерация заново, без пропусков (номер выдаётся в той же транзакции). Счёт содержит один
 * или несколько заказов одного клиента и не создаёт долга: деньги считаются только по заказам (Шаг 8).
 */
@Injectable()
export class InvoicesService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
    private readonly orders: OrdersService,
    private readonly finance: FinanceService,
    private readonly settings: SettingsService,
    private readonly printer: PdfService,
  ) {}

  private async ownsOrders(ctx: AuthContext, orderIds: string[]): Promise<boolean> {
    if (hasPermission(ctx.user, 'orders.all')) return true;
    if (!hasPermission(ctx.user, 'orders.own')) return false;
    const { rows } = await this.pool.query(`select manager_id, client_id from orders where id = any($1::uuid[])`, [orderIds]);
    if (rows.length !== orderIds.length) return false;
    for (const o of rows) if (!(await this.orders.ownCheck(ctx, o))) return false;
    return true;
  }

  private async orderIdsOf(id: string): Promise<string[]> {
    const { rows } = await this.pool.query(`select order_id from invoice_orders where invoice_id = $1 order by position`, [id]);
    return rows.map((r) => r.order_id);
  }

  async create(ctx: AuthContext, input: { orderIds: string[]; idempotencyKey: string | null }, ip: string | null): Promise<InvoiceCreated> {
    if (input.idempotencyKey) {
      const { rows } = await this.pool.query(`select id, number from invoices where idempotency_key = $1`, [input.idempotencyKey]);
      if (rows[0]) return { id: rows[0].id, number: rows[0].number };
    }
    const ids = [...new Set(input.orderIds)];
    if (!ids.length || ids.some((x) => !UUID.test(x))) throw Errors.badRequest('Выберите заказы');
    if (!(await this.ownsOrders(ctx, ids))) throw Errors.notFound();
    try {
      return await this.db.transaction(async (tx) => {
        const { rows: os } = await tx.execute<{ id: string; number: string; client_id: string; status: string }>(sql`
          select id, number, client_id, status from orders where id in (${sql.join(ids.map((x) => sql`${x}::uuid`), sql`, `)}) order by number`);
        if (os.length !== ids.length) throw Errors.notFound();
        if (new Set(os.map((o) => o.client_id)).size > 1) throw Errors.badRequest('В одном счёте — заказы одного клиента (У9-2)');
        if (os.some((o) => o.status === 'cancelled' || o.status === 'cancelling')) throw Errors.badRequest('Отменённый заказ в счёт не включается');
        if (os.some((o) => o.status === 'closing')) throw Errors.badRequest('Заказ закрывается по факту: счёт выставляется после завершения');
        const { rows: y } = await tx.execute<{ y: number }>(sql`select extract(year from now() at time zone 'Asia/Tashkent')::int as y`);
        const year = y[0]!.y;
        const { rows: seq } = await tx.execute<{ v: number }>(sql`
          insert into document_sequences (prefix, next_value) values (${`S-${year}`}, 2)
          on conflict (prefix) do update set next_value = document_sequences.next_value + 1
          returning next_value - 1 as v`);
        const n = seq[0]!.v;
        const number = `S-${year}-${String(n).padStart(4, '0')}`;
        const requisites = await this.settings.company(tx);
        const content = await invoiceContent(tx, os.map((o) => o.id));
        const { rows } = await tx.execute<{ id: string }>(sql`
          insert into invoices (number, year, seq, client_id, requisites, created_by, idempotency_key)
          values (${number}, ${year}, ${n}, ${os[0]!.client_id}, ${JSON.stringify(requisites)}::jsonb, ${ctx.user.id}, ${input.idempotencyKey}) returning id`);
        const id = rows[0]!.id;
        let pos = 1;
        for (const o of os) {
          await tx.execute(sql`insert into invoice_orders (invoice_id, order_id, position) values (${id}, ${o.id}, ${pos++})`);
          await tx.execute(sql`insert into order_events (order_id, by_id, type, data) values (${o.id}, ${ctx.user.id}, 'invoice_created', ${JSON.stringify({ invoice: number })}::jsonb)`);
        }
        await tx.execute(sql`
          insert into invoice_versions (invoice_id, version, reason, total, content) values (${id}, 1, 'Счёт выставлен', ${content.total}, ${JSON.stringify(content)}::jsonb)`);
        await this.audit.write(tx, { actorId: ctx.user.id, action: 'invoice.created', objectType: 'invoice', objectId: id, newValues: { number, orders: os.map((o) => o.number), total: content.total }, ip });
        return { id, number };
      });
    } catch (err) {
      const e = err as { code?: string; cause?: { code?: string } };
      if ((e?.code === '23505' || e?.cause?.code === '23505') && input.idempotencyKey) {
        const { rows } = await this.pool.query(`select id, number from invoices where idempotency_key = $1`, [input.idempotencyKey]);
        if (rows[0]) return { id: rows[0].id, number: rows[0].number };
      }
      throw err;
    }
  }

  /** Отмена ошибочного счёта с причиной (У9-24): номер остаётся в истории. */
  async cancel(ctx: AuthContext, id: string, reason: string, ip: string | null): Promise<void> {
    if (!UUID.test(id)) throw Errors.notFound();
    const orderIds = await this.orderIdsOf(id);
    if (!orderIds.length || !(await this.ownsOrders(ctx, orderIds))) throw Errors.notFound();
    await this.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ number: string; status: string }>(sql`select number, status from invoices where id = ${id} for update`);
      if (rows[0]!.status !== 'active') throw conflict('Счёт уже отменён');
      await tx.execute(sql`update invoices set status = 'cancelled', cancelled_by = ${ctx.user.id}, cancelled_at = now(), cancel_reason = ${reason} where id = ${id}`);
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'invoice.cancelled', objectType: 'invoice', objectId: id, newValues: { number: rows[0]!.number }, reason, ip });
    });
  }

  /** Видят: оформляющие (свои заказы), руководство, кассир и бухгалтер (У9-24). */
  private async canSee(ctx: AuthContext, id: string): Promise<boolean> {
    if (hasPermission(ctx.user, 'orders.all') || hasPermission(ctx.user, 'invoices.view')) return true;
    const ids = await this.orderIdsOf(id);
    return ids.length > 0 && (await this.ownsOrders(ctx, ids));
  }

  async get(ctx: AuthContext, id: string, version?: number): Promise<InvoiceView & { requisites: Requisites }> {
    if (!UUID.test(id) || !(await this.canSee(ctx, id))) throw Errors.notFound();
    const { rows } = await this.pool.query(
      `select i.*, c.name as client, u.full_name as created_name, x.full_name as cancelled_name
         from invoices i join clients c on c.id = i.client_id left join users u on u.id = i.created_by left join users x on x.id = i.cancelled_by where i.id = $1`,
      [id],
    );
    const i = rows[0];
    if (!i) throw Errors.notFound();
    const { rows: vers } = await this.pool.query(`select version, created_at, reason, total, content from invoice_versions where invoice_id = $1 order by version`, [id]);
    const cur = vers.find((v) => v.version === (version ?? i.version)) ?? vers.at(-1);
    const content = cur.content as InvoiceContent;
    const money = await Promise.all(
      content.orders.map(async (o) => {
        const m = await this.finance.orderMoney(o.id);
        return { orderId: o.id, number: o.number, total: m.total, paid: m.paid, left: m.left };
      }),
    );
    const orderIds = content.orders.map((o) => o.id);
    return {
      id: i.id,
      number: i.number,
      status: i.status,
      clientId: i.client_id,
      clientName: i.client,
      version: cur.version,
      createdAt: i.created_at.toISOString(),
      createdBy: i.created_name,
      cancelReason: i.cancel_reason,
      cancelledBy: i.cancelled_name,
      cancelledAt: i.cancelled_at?.toISOString() ?? null,
      content,
      money,
      left: money.reduce((s, m) => s + m.left, 0),
      versions: vers.map((v) => ({ version: v.version, createdAt: v.created_at.toISOString(), reason: v.reason, total: Number(v.total) })),
      can: { cancel: i.status === 'active' && (await this.ownsOrders(ctx, orderIds)) },
      requisites: i.requisites as Requisites,
      missingRequisites: missingRequisites(i.requisites as Requisites),
    };
  }

  async list(ctx: AuthContext, q: { clientId?: string; orderId?: string }): Promise<InvoiceRow[]> {
    const args: unknown[] = [];
    const where: string[] = [];
    if (q.clientId && UUID.test(q.clientId)) {
      args.push(q.clientId);
      where.push(`i.client_id = $${args.length}`);
    }
    if (q.orderId && UUID.test(q.orderId)) {
      args.push(q.orderId);
      where.push(`exists (select 1 from invoice_orders x where x.invoice_id = i.id and x.order_id = $${args.length})`);
    }
    if (!hasPermission(ctx.user, 'orders.all') && !hasPermission(ctx.user, 'invoices.view')) {
      if (!hasPermission(ctx.user, 'orders.own')) throw Errors.forbidden();
      args.push(ctx.user.id);
      where.push(`not exists (select 1 from invoice_orders x join orders o on o.id = x.order_id join clients c on c.id = o.client_id
                   where x.invoice_id = i.id and not (o.manager_id = $${args.length} or c.responsible_manager_id = $${args.length}))`);
    }
    const { rows } = await this.pool.query(
      `select i.id, i.number, i.status, i.version, i.created_at, c.name as client,
              (select total from invoice_versions v where v.invoice_id = i.id and v.version = i.version) as total,
              (select array_agg(o.number order by x.position) from invoice_orders x join orders o on o.id = x.order_id where x.invoice_id = i.id) as orders
         from invoices i join clients c on c.id = i.client_id
        ${where.length ? `where ${where.join(' and ')}` : ''} order by i.created_at desc limit 300`,
      args,
    );
    return rows.map((r) => ({ id: r.id, number: r.number, status: r.status, clientName: r.client, orders: r.orders ?? [], total: Number(r.total), version: r.version, createdAt: r.created_at.toISOString() }));
  }

  async pdf(ctx: AuthContext, id: string, lang: DocLang, version?: number): Promise<{ file: Buffer; name: string }> {
    const v = await this.get(ctx, id, version);
    assertRequisites(v.requisites);
    const html = invoiceHtml(v, { logo: this.printer.logo(), fontCss: this.printer.fontCss(), lang, requisites: v.requisites });
    return { file: await this.printer.render(html), name: `${v.number}${v.version > 1 ? `-v${v.version}` : ''}.pdf` };
  }
}
