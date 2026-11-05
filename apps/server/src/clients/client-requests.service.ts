import { Inject, Injectable } from '@nestjs/common';
import type { AccessDecision, AccessGrant, AccessRequest, GrantScope } from '@mars/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { Errors } from '../common/errors';
import type { Database } from '../db/client';
import { DB, PG_POOL } from '../db/db.tokens';
import { clientAccessGrants, clientAccessRequests, clients } from '../db/schema';
import { canManageClients, resolveAccess } from './client-access';
import { ClientsService, conflictError, toManagerRef } from './clients.service';

const UUID = /^[0-9a-f-]{36}$/i;

/**
 * Чужой клиент (№29) и доступ к базе (№26).
 * - Менеджер видит «Клиент закреплён за другим менеджером» и отправляет запрос.
 * - Главный менеджер разрешает разово (ответственный не меняется), передаёт клиента или отказывает.
 * - Главный менеджер даёт доступ ко всей базе, к клиентам коллеги или к одному клиенту,
 *   отдельно «просмотр» и «изменение», и отзывает его.
 */
@Injectable()
export class ClientRequestsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
    private readonly clients: ClientsService,
  ) {}

  // ---------- Запрос на чужого клиента ----------

  async request(ctx: AuthContext, clientId: string, comment: string | null, ip: string | null): Promise<void> {
    if (canManageClients(ctx)) throw Errors.badRequest('Руководителю запрос не нужен');
    if (!UUID.test(clientId)) throw Errors.notFound();
    const [c] = await this.db.select({ status: clients.status, manager: clients.responsibleManagerId }).from(clients).where(eq(clients.id, clientId));
    // Запросить можно только действующего клиента; о заявках коллег менеджер не узнаёт.
    if (!c || c.status !== 'active') throw Errors.notFound();
    const access = await resolveAccess(this.pool, ctx, clientId);
    if (access && (access.level === 'edit' || access.level === 'work')) throw Errors.badRequest('Клиент уже доступен');
    try {
      await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(clientAccessRequests)
          .values({ clientId, requestedBy: ctx.user.id, comment: comment?.trim() || null })
          .returning({ id: clientAccessRequests.id });
        await this.audit.write(tx, {
          actorId: ctx.user.id,
          action: 'client.access_requested',
          objectType: 'client',
          objectId: clientId,
          newValues: { requestId: row!.id, ...(comment ? { comment } : {}) },
          ip,
        });
      });
    } catch (err) {
      const e = err as { code?: string; cause?: { code?: string } };
      // Повторное нажатие: запрос уже отправлен и ждёт решения.
      if (e?.code === '23505' || e?.cause?.code === '23505') return;
      throw err;
    }
  }

  async pendingRequests(ctx: AuthContext): Promise<AccessRequest[]> {
    if (!canManageClients(ctx)) throw Errors.forbidden();
    const { rows } = await this.pool.query(
      `select r.id, r.created_at, r.client_id, c.name as client_name, m.full_name as manager_name,
              u.full_name as requested_by, u.id as requested_by_id, r.comment
         from client_access_requests r
         join clients c on c.id = r.client_id
         join users u on u.id = r.requested_by
         left join users m on m.id = c.responsible_manager_id
        where r.status = 'pending' order by r.created_at`,
    );
    return rows.map((r) => ({
      id: r.id,
      at: r.created_at.toISOString(),
      clientId: r.client_id,
      clientName: r.client_name,
      managerName: r.manager_name,
      requestedBy: r.requested_by,
      requestedById: r.requested_by_id,
      comment: r.comment,
    }));
  }

  async decide(ctx: AuthContext, requestId: string, decision: AccessDecision, comment: string | null, ip: string | null): Promise<void> {
    if (!canManageClients(ctx)) throw Errors.forbidden();
    if (!UUID.test(requestId)) throw Errors.notFound();
    await this.db.transaction(async (tx) => {
      const [req] = await tx
        .update(clientAccessRequests)
        .set({ status: decision, decidedBy: ctx.user.id, decidedAt: new Date(), decisionComment: comment?.trim() || null })
        .where(and(eq(clientAccessRequests.id, requestId), eq(clientAccessRequests.status, 'pending')))
        .returning();
      // Уже решено другим руководителем — повторно не решаем.
      if (!req) throw conflictError();

      if (decision === 'one_time') {
        // Разовое разрешение не меняет ответственного (№29); погашается первым заказом.
        await tx.insert(clientAccessGrants).values({
          managerId: req.requestedBy,
          scope: 'client',
          clientId: req.clientId,
          canEdit: false,
          oneTime: true,
          grantedBy: ctx.user.id,
        });
      } else if (decision === 'transfer') {
        const [c] = await tx
          .select({ from: clients.responsibleManagerId, status: clients.status })
          .from(clients)
          .where(eq(clients.id, req.clientId))
          .for('update');
        if (c?.status !== 'active') throw Errors.notFound();
        await tx
          .update(clients)
          .set({ responsibleManagerId: req.requestedBy, updatedAt: new Date(), version: sql`${clients.version} + 1` })
          .where(eq(clients.id, req.clientId));
        await this.clients.recordTransfer(tx, ctx, req.clientId, null, c.from, req.requestedBy, comment, ip);
      }
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'client.access_decided',
        objectType: 'client',
        objectId: req.clientId,
        newValues: { decision, requestedBy: req.requestedBy },
        reason: comment ?? undefined,
        ip,
      });
    });
  }

  // ---------- Доступ к базе (№26) ----------

  async grants(ctx: AuthContext): Promise<AccessGrant[]> {
    if (!canManageClients(ctx)) throw Errors.forbidden();
    const { rows } = await this.pool.query(
      `select g.id, g.created_at, g.scope, g.can_edit, g.one_time, g.client_id, c.name as client_name,
              m.id as m_id, m.full_name as m_name, m.status as m_status,
              t.id as t_id, t.full_name as t_name, t.status as t_status, b.full_name as by_name
         from client_access_grants g
         join users m on m.id = g.manager_id
         left join users t on t.id = g.target_manager_id
         left join clients c on c.id = g.client_id
         left join users b on b.id = g.granted_by
        where g.revoked_at is null and g.used_at is null
        order by m.full_name, g.created_at`,
    );
    return rows.map((r) => ({
      id: r.id,
      at: r.created_at.toISOString(),
      manager: toManagerRef({ id: r.m_id, name: r.m_name, status: r.m_status })!,
      scope: r.scope,
      targetManager: toManagerRef({ id: r.t_id, name: r.t_name, status: r.t_status }),
      clientId: r.client_id,
      clientName: r.client_name,
      canEdit: r.can_edit,
      oneTime: r.one_time,
      grantedBy: r.by_name,
    }));
  }

  async grant(
    ctx: AuthContext,
    input: { managerId: string; scope: GrantScope; targetManagerId: string | null; clientId: string | null; canEdit: boolean },
    ip: string | null,
  ): Promise<string> {
    if (!canManageClients(ctx)) throw Errors.forbidden();
    const { rows } = await this.pool.query(`select 1 from users where id = $1 and role = 'manager' and status = 'active'`, [
      UUID.test(input.managerId) ? input.managerId : null,
    ]);
    if (!rows.length) throw Errors.badRequest('Доступ выдаётся действующему менеджеру');
    if (input.scope === 'manager') {
      if (!input.targetManagerId || input.targetManagerId === input.managerId) throw Errors.badRequest('Выберите коллегу');
      await this.clients.assertManager(input.targetManagerId);
    }
    if (input.scope === 'client') {
      const [c] = await this.db
        .select({ s: clients.status })
        .from(clients)
        .where(eq(clients.id, UUID.test(input.clientId ?? '') ? input.clientId! : '00000000-0000-0000-0000-000000000000'));
      if (c?.s !== 'active') throw Errors.notFound();
    }
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(clientAccessGrants)
        .values({
          managerId: input.managerId,
          scope: input.scope,
          targetManagerId: input.scope === 'manager' ? input.targetManagerId : null,
          clientId: input.scope === 'client' ? input.clientId : null,
          canEdit: input.canEdit,
          grantedBy: ctx.user.id,
        })
        .returning({ id: clientAccessGrants.id });
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'client.access_granted',
        objectType: input.scope === 'client' ? 'client' : 'user',
        objectId: input.scope === 'client' ? input.clientId! : input.managerId,
        newValues: { grantId: row!.id, ...input },
        ip,
      });
      return row!.id;
    });
  }

  async revoke(ctx: AuthContext, grantId: string, ip: string | null): Promise<void> {
    if (!canManageClients(ctx)) throw Errors.forbidden();
    if (!UUID.test(grantId)) throw Errors.notFound();
    await this.db.transaction(async (tx) => {
      const [g] = await tx
        .update(clientAccessGrants)
        .set({ revokedAt: new Date() })
        .where(and(eq(clientAccessGrants.id, grantId), isNull(clientAccessGrants.revokedAt)))
        .returning();
      if (!g) throw Errors.notFound();
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'client.access_revoked',
        objectType: g.clientId ? 'client' : 'user',
        objectId: g.clientId ?? g.managerId,
        oldValues: { grantId, scope: g.scope, managerId: g.managerId, canEdit: g.canEdit, oneTime: g.oneTime },
        ip,
      });
    });
  }
}
