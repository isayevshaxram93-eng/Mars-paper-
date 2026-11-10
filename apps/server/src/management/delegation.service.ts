import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import type { DelegationView } from '@mars/shared';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { AppError, Errors } from '../common/errors';
import type { Database } from '../db/client';
import { DB, PG_POOL } from '../db/db.tokens';

const UUID = /^[0-9a-f-]{36}$/i;
const conflict = (m: string) => new AppError(HttpStatus.CONFLICT, 'CONFLICT', m);

/**
 * Временный заместитель заведующего складом (№22, R-014, У9-23): назначает только владелец, с датой
 * и временем начала и окончания. Права склада проверяются при каждом запросе по действующему
 * назначению (AuthService.deputyUntil), поэтому по окончании срока отключаются сами.
 */
@Injectable()
export class DelegationService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
  ) {}

  async list(): Promise<DelegationView[]> {
    const { rows } = await this.pool.query(
      `select d.*, u.full_name as user_name, u.role as user_role, c.full_name as created_name, r.full_name as revoked_name
         from delegations d join users u on u.id = d.user_id left join users c on c.id = d.created_by left join users r on r.id = d.revoked_by
        order by d.ends_at desc limit 200`,
    );
    const now = Date.now();
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      userName: r.user_name,
      userRole: r.user_role,
      startsAt: r.starts_at.toISOString(),
      endsAt: r.ends_at.toISOString(),
      note: r.note,
      createdBy: r.created_name,
      createdAt: r.created_at.toISOString(),
      revokedAt: r.revoked_at?.toISOString() ?? null,
      revokedBy: r.revoked_name,
      revokeReason: r.revoke_reason,
      state: r.revoked_at ? 'revoked' : r.ends_at.getTime() <= now ? 'ended' : r.starts_at.getTime() > now ? 'planned' : 'active',
    }));
  }

  async assign(ctx: AuthContext, input: { userId: string; startsAt: Date; endsAt: Date; note: string | null }, ip: string | null): Promise<{ id: string }> {
    if (!UUID.test(input.userId)) throw Errors.notFound();
    if (input.endsAt.getTime() <= input.startsAt.getTime()) throw Errors.badRequest('Окончание должно быть позже начала');
    if (input.endsAt.getTime() <= Date.now()) throw Errors.badRequest('Срок уже прошёл');
    return this.db.transaction(async (tx) => {
      const { rows: u } = await tx.execute<{ role: string; status: string; full_name: string }>(sql`select role, status, full_name from users where id = ${input.userId} for update`);
      if (!u[0]) throw Errors.notFound();
      if (u[0].status !== 'active') throw Errors.badRequest('Сотрудник заблокирован');
      // Владелец и сам заведующий складом заместителем не назначаются.
      if (u[0].role === 'owner' || u[0].role === 'warehouse') throw Errors.badRequest('Этого сотрудника нельзя назначить заместителем');
      const { rows: overlap } = await tx.execute(sql`
        select 1 from delegations where user_id = ${input.userId} and revoked_at is null
           and starts_at < ${input.endsAt} and ends_at > ${input.startsAt}`);
      if (overlap.length) throw conflict('У сотрудника уже есть назначение на это время');
      const { rows } = await tx.execute<{ id: string }>(sql`
        insert into delegations (user_id, starts_at, ends_at, note, created_by)
        values (${input.userId}, ${input.startsAt}, ${input.endsAt}, ${input.note}, ${ctx.user.id}) returning id`);
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'delegation.assigned',
        objectType: 'user',
        objectId: input.userId,
        newValues: { name: u[0].full_name, startsAt: input.startsAt.toISOString(), endsAt: input.endsAt.toISOString(), note: input.note },
        ip,
      });
      return { id: rows[0]!.id };
    });
  }

  /** Досрочное окончание: запись остаётся в истории с причиной. */
  async revoke(ctx: AuthContext, id: string, reason: string, ip: string | null): Promise<void> {
    if (!UUID.test(id)) throw Errors.notFound();
    await this.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ user_id: string; revoked_at: Date | null; ends_at: Date }>(sql`
        select user_id, revoked_at, ends_at from delegations where id = ${id} for update`);
      const d = rows[0];
      if (!d) throw Errors.notFound();
      if (d.revoked_at || new Date(d.ends_at).getTime() <= Date.now()) throw conflict('Назначение уже закончилось');
      await tx.execute(sql`update delegations set revoked_at = now(), revoked_by = ${ctx.user.id}, revoke_reason = ${reason} where id = ${id}`);
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'delegation.revoked', objectType: 'user', objectId: d.user_id, reason, ip });
    });
  }

  /** Кого можно назначить: активные сотрудники, кроме владельца и заведующего складом. */
  async candidates(): Promise<Array<{ id: string; fullName: string; role: string }>> {
    const { rows } = await this.pool.query(
      `select id, full_name, role from users where status = 'active' and role not in ('owner', 'warehouse') order by full_name`,
    );
    return rows.map((r) => ({ id: r.id, fullName: r.full_name, role: r.role }));
  }
}
