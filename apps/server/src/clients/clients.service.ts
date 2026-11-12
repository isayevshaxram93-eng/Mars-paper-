import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  normalizeInn,
  normalizeName,
  normalizePhone,
  type CallResult,
  type ClientCard,
  type ClientRow,
  type ClientsSummary,
  type ContactRole,
  type DuplicateMatch,

  type ManagerRef,
} from '@mars/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { AppError, Errors } from '../common/errors';
import type { Database } from '../db/client';
import { DB, PG_POOL } from '../db/db.tokens';
import type { Executor } from '../db/db.types';
import { clientAssignments, clients, users } from '../db/schema';
import {
  MANAGER_SOURCE,
  MANAGER_VISIBLE,
  atLeast,
  canManageClients,
  canOrder,
  requireAccess,
  resolveAccess,
  type AccessLevel,
} from './client-access';

export interface ClientInput {
  name: string;
  phone: string;
  inn: string | null;
  address: string | null;
}

export interface ListFilter {
  q?: string;
  view: 'all' | 'pending' | 'mine_requests';
  managerId?: string;
  limit: number;
}

/** Строка реестра: сколько показывать, чтобы список открывался мгновенно. */
const LIST_LIMIT = 300;

/** Ошибка «уже есть такой клиент» с найденными совпадениями (№88). */
function duplicateError(matches: DuplicateMatch[]): AppError {
  const fields: Record<string, string> = {};
  for (const m of matches) fields[m.field] = 'duplicate';
  return new AppError(HttpStatus.CONFLICT, 'DUPLICATE', 'Такой клиент уже есть', { fields, duplicates: matches });
}

/** Совпало только имя (К3-3): возможно, это другой клиент — нужно подтверждение сотрудника. */
function nameMatchError(matches: DuplicateMatch[]): AppError {
  return new AppError(HttpStatus.CONFLICT, 'NAME_MATCH', 'Клиент с таким названием уже есть', {
    fields: { name: 'name_match' },
    duplicates: matches,
  });
}

/**
 * Проверка перед сохранением (№88, К3-3): совпадение телефона или ИНН — отказ,
 * совпадение только имени — отказ, пока сотрудник не подтвердит «Это другой клиент».
 * Возвращает id клиентов с тем же именем, которые сотрудник подтвердил как другие.
 */
function checkMatches(matches: DuplicateMatch[], acceptNameMatch: boolean): string[] {
  const blocking = matches.filter((m) => m.blocking);
  if (blocking.length) throw duplicateError(blocking);
  if (matches.length && !acceptNameMatch) throw nameMatchError(matches);
  return matches.map((m) => m.clientId);
}

export const conflictError = () =>
  new AppError(HttpStatus.CONFLICT, 'CONFLICT', 'Карточку уже изменил другой сотрудник. Обновите её.');

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}

export function toManagerRef(row: { id: string | null; name: string | null; status?: string | null }): ManagerRef | null {
  return row.id ? { id: row.id, fullName: row.name ?? '', active: row.status !== 'blocked' } : null;
}

/**
 * Клиенты: реестр, карточка, заявки и подтверждение, дубли, передача (ТЗ 1.1, раздел 3.1).
 * Каждый запрос проверяет, виден ли клиент этому сотруднику (client-access.ts).
 */

/**
 * Последняя покупка (замечание приёмки №2): дата последней ФАКТИЧЕСКОЙ выдачи товара клиенту —
 * по выданным позициям заказов; созданные, но не выданные и отменённые заказы покупкой не считаются.
 * Считается из выдач при каждом чтении, поэтому после новой выдачи обновляется сама.
 */
const LAST_PURCHASE = `(select max(l.issued_at) from order_lines l join orders o on o.id = l.order_id where o.client_id = c.id and l.state = 'issued' and o.status <> 'cancelled')`;
@Injectable()
export class ClientsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
  ) {}

  // ---------- Реестр ----------

  async list(ctx: AuthContext, f: ListFilter): Promise<{ rows: ClientRow[]; truncated: boolean }> {
    const manage = canManageClients(ctx);
    const params: unknown[] = [ctx.user.id];
    // $1 — всегда id сотрудника (PostgreSQL требует, чтобы параметр использовался).
    const where: string[] = [manage ? '$1::uuid is not null' : MANAGER_VISIBLE];
    const p = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };

    if (f.view === 'pending') where.push(`c.status = 'pending'`);
    else if (f.view === 'mine_requests') where.push(`c.status <> 'active' and c.requested_by = $1`);
    else where.push(`c.status = 'active'`);

    if (f.managerId && manage) where.push(`c.responsible_manager_id = ${p(f.managerId)}`);

    const q = f.q?.trim();
    if (q) {
      const like = p(`%${q.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
      const nameNorm = normalizeName(q);
      const parts = [`lower(c.name) like ${like}`, `c.name_norm like ${p(`%${nameNorm}%`)}`];
      const digits = q.replace(/\D/g, '');
      if (digits.length >= 3) {
        const d = p(`%${digits}%`);
        parts.push(`c.phone like ${d}`, `c.inn like ${d}`);
        parts.push(`exists (select 1 from client_contacts cc where cc.client_id = c.id and cc.archived_at is null and cc.phone like ${d})`);
      }
      where.push(`(${parts.join(' or ')})`);
    }

    const limit = Math.min(f.limit, LIST_LIMIT);
    const { rows } = await this.pool.query(
      `select c.id, c.name, c.phone, c.status, ${LAST_PURCHASE} as last_purchase_at, c.created_at,
              m.id as manager_id, m.full_name as manager_name, m.status as manager_status,
              (select count(*)::int from client_branches b where b.client_id = c.id and b.archived_at is null) as branches,
              ${manage ? `'all'` : MANAGER_SOURCE} as access
         from clients c
         left join users m on m.id = c.responsible_manager_id
        where ${where.join(' and ')}
        order by c.name
        limit ${limit + 1}`,
      params,
    );
    const truncated = rows.length > limit;
    return {
      truncated,
      rows: rows.slice(0, limit).map((r) => ({
        id: r.id,
        name: r.name,
        phone: r.phone,
        status: r.status,
        manager: toManagerRef({ id: r.manager_id, name: r.manager_name, status: r.manager_status }),
        branches: r.branches,
        lastPurchaseAt: r.last_purchase_at?.toISOString() ?? null,
        createdAt: r.created_at.toISOString(),
        access: r.access,
      })),
    };
  }

  async summary(ctx: AuthContext): Promise<ClientsSummary> {
    const manage = canManageClients(ctx);
    const { rows } = await this.pool.query<ClientsSummary>(
      `select
         (select count(*)::int from clients where status = 'pending' and requested_by = $1) as "pendingMine",
         ${manage ? `(select count(*)::int from clients where status = 'pending')` : '0'} as "pendingToConfirm",
         ${manage ? `(select count(*)::int from client_access_requests where status = 'pending')` : '0'} as "accessRequests"`,
      [ctx.user.id],
    );
    return rows[0]!;
  }

  /** Менеджеры, которым можно поручить клиента: действующие менеджеры и главные менеджеры. */
  async managers(): Promise<ManagerRef[]> {
    const { rows } = await this.pool.query(
      `select id, full_name as name, status, role from users
        where role in ('manager', 'chief_manager') and status = 'active' order by full_name`,
    );
    return rows.map((r) => ({ ...toManagerRef({ id: r.id, name: r.name, status: r.status })!, role: r.role }));
  }

  // ---------- Дубли (№88) ----------

  async findDuplicates(ctx: AuthContext, input: Partial<ClientInput>, excludeId?: string): Promise<DuplicateMatch[]> {
    const checks: Array<[DuplicateMatch['field'], string, string]> = [];
    if (input.name && normalizeName(input.name)) checks.push(['name', 'c.name_norm', normalizeName(input.name)]);
    if (input.phone && normalizePhone(input.phone).length >= 9) checks.push(['phone', 'c.phone', normalizePhone(input.phone)]);
    if (input.inn && normalizeInn(input.inn)) checks.push(['inn', 'c.inn', normalizeInn(input.inn)]);
    if (checks.length === 0) return [];

    const out: DuplicateMatch[] = [];
    for (const [field, column, value] of checks) {
      const { rows } = await this.pool.query(
        `select c.id, c.name, c.status, m.full_name as manager_name,
                exists (select 1 from client_access_requests r where r.client_id = c.id
                          and r.requested_by = $3 and r.status = 'pending') as request_pending
           from clients c left join users m on m.id = c.responsible_manager_id
          where ${column} = $1 and c.status <> 'rejected' and ($2::uuid is null or c.id <> $2::uuid)
          order by c.created_at
          limit ${field === 'name' ? 3 : 1}`,
        [value, excludeId ?? null, ctx.user.id],
      );
      for (const r of rows) {
        const access = await resolveAccess(this.pool, ctx, r.id);
        out.push({
          field,
          // К3-3: телефон и ИНН — настоящий дубль; имя — только предупреждение.
          blocking: field !== 'name',
          clientId: r.id,
          name: r.name,
          status: r.status,
          managerName: r.manager_name,
          canOpen: access !== null,
          requestPending: r.request_pending,
        });
      }
    }
    return out;
  }

  // ---------- Карточка ----------

  async card(ctx: AuthContext, id: string): Promise<ClientCard> {
    const access = await requireAccess(this.pool, ctx, id, 'view');
    const { rows } = await this.pool.query(
      `select c.*, ${LAST_PURCHASE} as last_purchase_at, m.full_name as manager_name, m.status as manager_status, rq.full_name as requested_name
         from clients c
         left join users m on m.id = c.responsible_manager_id
         left join users rq on rq.id = c.requested_by
        where c.id = $1`,
      [id],
    );
    const c = rows[0];
    if (!c) throw Errors.notFound();

    const [branches, contacts, drivers, calls, assignments] = await Promise.all([
      this.pool.query(
        `select b.id, b.name, b.address, m.id as manager_id, m.full_name as manager_name, m.status as manager_status
           from client_branches b left join users m on m.id = b.responsible_manager_id
          where b.client_id = $1 and b.archived_at is null order by b.created_at`,
        [id],
      ),
      this.pool.query(
        `select id, branch_id, full_name, position, phone, roles from client_contacts
          where client_id = $1 and archived_at is null order by created_at`,
        [id],
      ),
      this.pool.query(
        `select id, full_name, phone, vehicle_plate from client_drivers
          where client_id = $1 and archived_at is null order by created_at`,
        [id],
      ),
      this.pool.query(
        `select cl.id, cl.at, u.full_name as by_name, cl.result, cl.comment, cl.next_contact_date::text as next
           from client_calls cl left join users u on u.id = cl.by_id
          where cl.client_id = $1 order by cl.at desc limit 50`,
        [id],
      ),
      this.pool.query(
        `select a.id, a.at, b.name as branch_name, f.full_name as from_name, t.full_name as to_name,
                u.full_name as by_name, a.reason
           from client_assignments a
           left join client_branches b on b.id = a.branch_id
           left join users f on f.id = a.from_manager_id
           left join users t on t.id = a.to_manager_id
           left join users u on u.id = a.by_id
          where a.client_id = $1 order by a.at desc limit 50`,
        [id],
      ),
    ]);

    const level: AccessLevel = access.level;
    return {
      id: c.id,
      name: c.name,
      phone: c.phone,
      inn: c.inn,
      address: c.address,
      status: c.status,
      rejectReason: c.reject_reason,
      manager: toManagerRef({ id: c.responsible_manager_id, name: c.manager_name, status: c.manager_status }),
      requestedBy: c.requested_name,
      createdAt: c.created_at.toISOString(),
      lastPurchaseAt: c.last_purchase_at?.toISOString() ?? null,
      version: c.version,
      canEdit: atLeast(level, 'edit') && c.status !== 'rejected',
      canManage: level === 'manage',
      canWork: atLeast(level, 'work') && c.status !== 'rejected',
      canOrder: c.status === 'active' && canOrder(access),
      oneTimeAccess: access.source === 'one_time',
      branches: branches.rows.map((b) => ({
        id: b.id,
        name: b.name,
        address: b.address,
        manager: toManagerRef({ id: b.manager_id, name: b.manager_name, status: b.manager_status }),
      })),
      contacts: contacts.rows.map((r) => ({
        id: r.id,
        branchId: r.branch_id,
        fullName: r.full_name,
        position: r.position,
        phone: r.phone,
        roles: r.roles as ContactRole[],
      })),
      drivers: drivers.rows.map((r) => ({ id: r.id, fullName: r.full_name, phone: r.phone, vehiclePlate: r.vehicle_plate })),
      calls: calls.rows.map((r) => ({
        id: String(r.id),
        at: r.at.toISOString(),
        by: r.by_name,
        result: r.result as CallResult,
        comment: r.comment,
        nextContactDate: r.next,
      })),
      assignments: assignments.rows.map((r) => ({
        id: String(r.id),
        at: r.at.toISOString(),
        branchName: r.branch_name,
        from: r.from_name,
        to: r.to_name,
        by: r.by_name,
        reason: r.reason,
      })),
      orders: [],
    };
  }

  // ---------- Новый клиент (№28) ----------

  /**
   * Менеджер подаёт заявку — клиент попадает в базу после подтверждения главного менеджера (№28).
   * Владелец и главный менеджер добавляют клиента сразу, указав ответственного менеджера.
   */
  async create(
    ctx: AuthContext,
    input: ClientInput,
    managerId: string | null,
    acceptNameMatch: boolean,
    ip: string | null,
  ): Promise<{ id: string; status: 'pending' | 'active' }> {
    const manage = canManageClients(ctx);
    if (manage) {
      if (!managerId) throw Errors.badRequest('Укажите ответственного менеджера');
      await this.assertManager(managerId);
    }
    const values = this.prepare(input);
    const sameName = checkMatches(await this.findDuplicates(ctx, input), acceptNameMatch);

    const now = new Date();
    try {
      return await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(clients)
          .values({
            ...values,
            status: manage ? 'active' : 'pending',
            requestedBy: ctx.user.id,
            responsibleManagerId: manage ? managerId : null,
            decidedBy: manage ? ctx.user.id : null,
            decidedAt: manage ? now : null,
          })
          .returning({ id: clients.id });
        if (manage) {
          await tx.insert(clientAssignments).values({ clientId: row!.id, toManagerId: managerId, byId: ctx.user.id });
        }
        await this.audit.write(tx, {
          actorId: ctx.user.id,
          action: manage ? 'client.created' : 'client.requested',
          objectType: 'client',
          objectId: row!.id,
          // Подтверждение «это другой клиент» при совпадении имени сохраняется в журнале (К3-3).
          newValues: { ...input, ...(manage ? { managerId } : {}), ...(sameName.length ? { sameNameConfirmed: sameName } : {}) },
          ip,
        });
        return { id: row!.id, status: manage ? ('active' as const) : ('pending' as const) };
      });
    } catch (err) {
      // Два менеджера одновременно ввели одного клиента: второй получает те же совпадения.
      if (isUniqueViolation(err)) throw duplicateError((await this.findDuplicates(ctx, input)).filter((m) => m.blocking));
      throw err;
    }
  }

  private prepare(input: ClientInput) {
    return {
      name: input.name.trim().replace(/\s+/g, ' '),
      nameNorm: normalizeName(input.name),
      phone: normalizePhone(input.phone),
      inn: input.inn ? normalizeInn(input.inn) : null,
      address: input.address?.trim() || null,
    };
  }

  async assertManager(id: string): Promise<void> {
    const { rows } = await this.pool.query(
      `select 1 from users where id = $1 and role in ('manager', 'chief_manager') and status = 'active'`,
      [/^[0-9a-f-]{36}$/i.test(id) ? id : null],
    );
    if (!rows.length) throw Errors.badRequest('Ответственным может быть только действующий менеджер');
  }

  /** Подтверждение заявки и назначение ответственного менеджера (№28). */
  async confirm(ctx: AuthContext, id: string, managerId: string, ip: string | null): Promise<void> {
    await requireAccess(this.pool, ctx, id, 'manage');
    await this.assertManager(managerId);
    await this.db.transaction(async (tx) => {
      const now = new Date();
      const [row] = await tx
        .update(clients)
        .set({
          status: 'active',
          responsibleManagerId: managerId,
          decidedBy: ctx.user.id,
          decidedAt: now,
          updatedAt: now,
          version: sql`${clients.version} + 1`,
        })
        .where(and(eq(clients.id, id), eq(clients.status, 'pending')))
        .returning({ id: clients.id });
      // Заявку уже рассмотрел другой руководитель.
      if (!row) throw conflictError();
      await tx.insert(clientAssignments).values({ clientId: id, toManagerId: managerId, byId: ctx.user.id });
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'client.confirmed',
        objectType: 'client',
        objectId: id,
        newValues: { managerId },
        ip,
      });
    });
  }

  async reject(ctx: AuthContext, id: string, reason: string, ip: string | null): Promise<void> {
    await requireAccess(this.pool, ctx, id, 'manage');
    await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(clients)
        .set({
          status: 'rejected',
          rejectReason: reason,
          decidedBy: ctx.user.id,
          decidedAt: new Date(),
          updatedAt: new Date(),
          version: sql`${clients.version} + 1`,
        })
        .where(and(eq(clients.id, id), eq(clients.status, 'pending')))
        .returning({ id: clients.id });
      if (!row) throw conflictError();
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'client.rejected', objectType: 'client', objectId: id, reason, ip });
    });
  }

  // ---------- Изменение ----------

  /** Изменение основных данных. Чужие изменения не затираются: сверяется номер версии. */
  async update(
    ctx: AuthContext,
    id: string,
    input: ClientInput,
    version: number,
    acceptNameMatch: boolean,
    ip: string | null,
  ): Promise<void> {
    await requireAccess(this.pool, ctx, id, 'edit');
    const [before] = await this.db.select().from(clients).where(eq(clients.id, id));
    if (!before) throw Errors.notFound();
    if (before.status === 'rejected') throw Errors.forbidden();
    if (before.version !== version) throw conflictError();
    const values = this.prepare(input);
    // Имя проверяется, только если его меняют: уже принятые однофамильцы правке не мешают.
    const matches = (await this.findDuplicates(ctx, input, id)).filter(
      (m) => m.blocking || values.nameNorm !== before.nameNorm,
    );
    const sameName = checkMatches(matches, acceptNameMatch);
    try {
      await this.db.transaction(async (tx) => {
        const [row] = await tx
          .update(clients)
          .set({ ...values, updatedAt: new Date(), version: sql`${clients.version} + 1` })
          .where(and(eq(clients.id, id), eq(clients.version, version)))
          .returning();
        if (!row) throw conflictError();
        const changed = (['name', 'phone', 'inn', 'address'] as const).filter((k) => before[k] !== row[k]);
        if (changed.length) {
          await this.audit.write(tx, {
            actorId: ctx.user.id,
            action: 'client.updated',
            objectType: 'client',
            objectId: id,
            oldValues: Object.fromEntries(changed.map((k) => [k, before[k]])),
            newValues: {
              ...Object.fromEntries(changed.map((k) => [k, row[k]])),
              ...(sameName.length ? { sameNameConfirmed: sameName } : {}),
            },
            ip,
          });
        }
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw duplicateError((await this.findDuplicates(ctx, input, id)).filter((m) => m.blocking));
      throw err;
    }
  }

  // ---------- Передача клиентов (№26) ----------

  /**
   * Передача одного или нескольких клиентов другому менеджеру — в том числе всей базы
   * уволенного сотрудника одному или нескольким коллегам. Старые заказы остаются за автором.
   */
  async transfer(ctx: AuthContext, ids: string[], toManagerId: string, reason: string | null, ip: string | null): Promise<number> {
    if (!canManageClients(ctx)) throw Errors.forbidden();
    await this.assertManager(toManagerId);
    const unique = [...new Set(ids)].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
    if (unique.length === 0) throw Errors.badRequest('Не выбраны клиенты');
    return this.db.transaction(async (tx) => {
      // Блокировка строк: два руководителя не передадут одного клиента одновременно в разные руки.
      const before = await tx
        .select({ id: clients.id, from: clients.responsibleManagerId })
        .from(clients)
        .where(and(inArray(clients.id, unique), eq(clients.status, 'active')))
        .for('update');
      if (before.length !== unique.length) throw Errors.notFound();
      let moved = 0;
      for (const b of before) {
        if (b.from === toManagerId) continue;
        await tx
          .update(clients)
          .set({ responsibleManagerId: toManagerId, updatedAt: new Date(), version: sql`${clients.version} + 1` })
          .where(eq(clients.id, b.id));
        await this.recordTransfer(tx, ctx, b.id, null, b.from, toManagerId, reason, ip);
        moved++;
      }
      return moved;
    });
  }

  async recordTransfer(
    tx: Executor,
    ctx: AuthContext,
    clientId: string,
    branchId: string | null,
    from: string | null,
    to: string | null,
    reason: string | null,
    ip: string | null,
  ): Promise<void> {
    await tx.insert(clientAssignments).values({ clientId, branchId, fromManagerId: from, toManagerId: to, byId: ctx.user.id, reason });
    await this.audit.write(tx, {
      actorId: ctx.user.id,
      action: 'client.transferred',
      objectType: 'client',
      objectId: clientId,
      oldValues: { managerId: from, ...(branchId ? { branchId } : {}) },
      newValues: { managerId: to, ...(branchId ? { branchId } : {}) },
      reason: reason ?? undefined,
      ip,
    });
  }

  /** Имя сотрудника для журнала и ответов. */
  async userName(id: string): Promise<string | null> {
    const [u] = await this.db.select({ n: users.fullName }).from(users).where(eq(users.id, id));
    return u?.n ?? null;
  }
}
