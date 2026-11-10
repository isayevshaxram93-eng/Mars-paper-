import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { hasPermission, type ReminderDraft, type ReminderView } from '@mars/shared';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { AppError, Errors } from '../common/errors';
import type { Database } from '../db/client';
import { DB, PG_POOL } from '../db/db.tokens';
import { date, sum } from '../documents/templates';
import { SettingsService } from '../settings/settings.service';

const UUID = /^[0-9a-f-]{36}$/i;

/**
 * Напоминание клиенту о долге через WhatsApp (№54, В-20, R-152; У9-14…У9-16). Программа только
 * открывает ссылку WhatsApp с готовым текстом; отправляет сотрудник сам. В истории — «Напоминание
 * открыто», а не «отправлено»: фактическую отправку программа не видит. Никаких подключений к WhatsApp.
 */
@Injectable()
export class RemindersService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  /** ГМ и владелец — любым клиентам; менеджер — только закреплённым за ним (У9-15). */
  private async allowed(ctx: AuthContext, clientId: string): Promise<{ name: string; phone: string }> {
    if (!UUID.test(clientId)) throw Errors.notFound();
    const { rows } = await this.pool.query(`select name, phone, responsible_manager_id from clients where id = $1`, [clientId]);
    const c = rows[0];
    if (!c) throw Errors.notFound();
    if (hasPermission(ctx.user, 'reminders.any')) return c;
    if (hasPermission(ctx.user, 'reminders.own') && c.responsible_manager_id === ctx.user.id) return c;
    throw Errors.forbidden();
  }

  private async phones(clientId: string, main: string): Promise<ReminderDraft['phones']> {
    const { rows } = await this.pool.query(
      `select id, full_name, phone, roles from client_contacts where client_id = $1 and archived_at is null and phone is not null order by full_name`,
      [clientId],
    );
    return [
      { contactId: null, label: '', phone: main, payment: false },
      ...rows.map((r) => ({ contactId: r.id as string, label: r.full_name as string, phone: r.phone as string, payment: (r.roles as string[]).includes('payment') })),
    ];
  }

  /** Долг клиента сейчас (Ф8-1): выдано − оплачено по заказам; номера заказов и ближайший срок. */
  private async debt(clientId: string) {
    const { rows } = await this.pool.query(
      `select o.number, o.due_at,
              greatest(coalesce((select sum(l.sum) from order_lines l where l.order_id = o.id and l.state = 'issued'), 0)
                       - coalesce((select sum(a.amount) from payment_allocations a where a.order_id = o.id), 0), 0)::bigint as debt
         from orders o where o.client_id = $1 and o.status <> 'cancelled' order by o.created_at`,
      [clientId],
    );
    const owed = rows.filter((r) => Number(r.debt) > 0);
    const due = owed.map((r) => r.due_at as Date | null).filter(Boolean).sort((a, b) => a!.getTime() - b!.getTime())[0] ?? null;
    return { debt: owed.reduce((s, r) => s + Number(r.debt), 0), orders: owed.map((r) => r.number as string), due };
  }

  async draft(ctx: AuthContext, clientId: string): Promise<ReminderDraft> {
    const c = await this.allowed(ctx, clientId);
    const phones = await this.phones(clientId, c.phone);
    const d = await this.debt(clientId);
    const s = await this.settings.current();
    const fill = (tpl: string) =>
      tpl
        .replaceAll('{client}', c.name)
        .replaceAll('{debt}', sum(d.debt))
        .replaceAll('{orders}', d.orders.join(', '))
        .replaceAll('{due}', d.due ? date(d.due) : '—')
        .replaceAll('{company}', s.company.name || 'Mars Paper')
        .replaceAll('{phone}', s.company.phone || '');
    return {
      clientId,
      clientName: c.name,
      phones,
      // По умолчанию — контакт с ролью «Оплата», иначе основной телефон (У9-14).
      defaultContactId: phones.find((p) => p.payment)?.contactId ?? null,
      debt: d.debt,
      orders: d.orders,
      due: d.due?.toISOString() ?? null,
      texts: { ru: fill(s.reminderTemplates.ru), uz: fill(s.reminderTemplates.uz) },
    };
  }

  /** Номер — только из сохранённых у клиента; ручной ввод запрещён (У9-14). */
  async open(ctx: AuthContext, input: { clientId: string; contactId: string | null; locale: 'ru' | 'uz'; text: string }, ip: string | null): Promise<{ url: string; id: number }> {
    const c = await this.allowed(ctx, input.clientId);
    const phone = (await this.phones(input.clientId, c.phone)).find((p) => p.contactId === input.contactId);
    if (!phone) throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Номер не из карточки клиента', { fields: { contactId: 'invalid' } });
    const d = await this.debt(input.clientId);
    const digits = phone.phone.replace(/\D/g, '');
    return this.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ id: number }>(sql`
        insert into client_reminders (client_id, by_id, contact_id, phone, locale, text, debt)
        values (${input.clientId}, ${ctx.user.id}, ${input.contactId}, ${digits}, ${input.locale}, ${input.text}, ${d.debt}) returning id`);
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'client.reminder_opened',
        objectType: 'client',
        objectId: input.clientId,
        newValues: { phone: digits, locale: input.locale, debt: d.debt, status: 'opened' },
        ip,
      });
      return { id: Number(rows[0]!.id), url: `https://wa.me/${digits}?text=${encodeURIComponent(input.text)}` };
    });
  }

  async history(ctx: AuthContext, clientId: string): Promise<ReminderView[]> {
    if (!UUID.test(clientId)) throw Errors.notFound();
    const { rows: c } = await this.pool.query(`select responsible_manager_id from clients where id = $1`, [clientId]);
    if (!c[0]) throw Errors.notFound();
    const sees =
      hasPermission(ctx.user, 'reminders.any') || hasPermission(ctx.user, 'reports.finance') || (hasPermission(ctx.user, 'clients.own') && c[0].responsible_manager_id === ctx.user.id);
    if (!sees) throw Errors.forbidden();
    const { rows } = await this.pool.query(
      `select r.id, r.at, u.full_name as by_name, r.phone, r.locale, r.text, r.debt, r.status from client_reminders r left join users u on u.id = r.by_id
        where r.client_id = $1 order by r.at desc limit 100`,
      [clientId],
    );
    return rows.map((r) => ({ id: Number(r.id), at: r.at.toISOString(), by: r.by_name, phone: r.phone, locale: r.locale, text: r.text, debt: Number(r.debt), status: 'opened' }));
  }
}
