import { hasPermission } from '@mars/shared';
import type { Pool } from 'pg';
import type { AuthContext } from '../auth/auth.decorators';
import { Errors } from '../common/errors';

/**
 * Кто что может с клиентом (ТЗ 1.1, раздел 8 «Клиенты»; №26, №29, №90–91):
 *  - manage — владелец и главный менеджер: видят всех, подтверждают, передают, дают доступ;
 *  - edit   — ответственный менеджер клиента или доступ «с изменением» от главного менеджера;
 *  - work   — менеджер филиала: видит клиента, ведёт контакты, водителей, разговоры;
 *  - view   — доступ «только просмотр» или разовое разрешение (№29).
 * Менеджер без доступа не узнаёт даже о существовании карточки (ответ «не найдено»).
 */
export type AccessLevel = 'manage' | 'edit' | 'work' | 'view';
export type AccessSource = 'all' | 'own' | 'branch' | 'grant' | 'one_time';

export function canManageClients(ctx: AuthContext): boolean {
  return hasPermission(ctx.user, 'clients.all');
}

/**
 * Условие SQL «клиент виден менеджеру» для запросов по таблице clients с псевдонимом c.
 * $1 — id менеджера. Чужие заявки и отклонённые заявки видит только их автор.
 */
export const MANAGER_VISIBLE = `(
  (c.status = 'active' and (
    c.responsible_manager_id = $1
    or exists (select 1 from client_branches b
               where b.client_id = c.id and b.archived_at is null and b.responsible_manager_id = $1)
    or exists (select 1 from client_access_grants g
               where g.manager_id = $1 and g.revoked_at is null and g.used_at is null and (
                 g.scope = 'all'
                 or (g.scope = 'manager' and g.target_manager_id = c.responsible_manager_id)
                 or (g.scope = 'client' and g.client_id = c.id)))
  ))
  or (c.status in ('pending', 'rejected') and c.requested_by = $1)
)`;

/** Источник доступа для строки реестра (подсказка менеджеру, почему он видит клиента). */
export const MANAGER_SOURCE = `case
  when c.responsible_manager_id = $1 or c.requested_by = $1 and c.status <> 'active' then 'own'
  when exists (select 1 from client_branches b
               where b.client_id = c.id and b.archived_at is null and b.responsible_manager_id = $1) then 'branch'
  when exists (select 1 from client_access_grants g
               where g.manager_id = $1 and g.revoked_at is null and g.used_at is null and g.one_time
                 and g.client_id = c.id) then 'one_time'
  else 'grant' end`;

const RANK: Record<AccessLevel, number> = { view: 0, work: 1, edit: 2, manage: 3 };

export interface ResolvedAccess {
  level: AccessLevel;
  source: AccessSource;
}

/** Уровень доступа сотрудника к клиенту или null, если клиент ему не виден. */
export async function resolveAccess(pool: Pool, ctx: AuthContext, clientId: string): Promise<ResolvedAccess | null> {
  if (!/^[0-9a-f-]{36}$/i.test(clientId)) return null;
  if (canManageClients(ctx)) {
    const { rows } = await pool.query('select 1 from clients where id = $1', [clientId]);
    return rows.length ? { level: 'manage', source: 'all' } : null;
  }
  if (!hasPermission(ctx.user, 'clients.own')) return null;
  const { rows } = await pool.query<{
    status: string;
    responsible: boolean;
    requester: boolean;
    branch: boolean;
    edit_grant: boolean;
    view_grant: boolean;
    one_time: boolean;
  }>(
    `select c.status,
            c.responsible_manager_id = $1 as responsible,
            c.requested_by = $1 as requester,
            exists (select 1 from client_branches b where b.client_id = c.id and b.archived_at is null
                      and b.responsible_manager_id = $1) as branch,
            exists (select 1 from client_access_grants g where g.manager_id = $1 and g.revoked_at is null
                      and g.used_at is null and not g.one_time and g.can_edit and (g.scope = 'all'
                      or (g.scope = 'manager' and g.target_manager_id = c.responsible_manager_id)
                      or (g.scope = 'client' and g.client_id = c.id))) as edit_grant,
            exists (select 1 from client_access_grants g where g.manager_id = $1 and g.revoked_at is null
                      and g.used_at is null and not g.one_time and (g.scope = 'all'
                      or (g.scope = 'manager' and g.target_manager_id = c.responsible_manager_id)
                      or (g.scope = 'client' and g.client_id = c.id))) as view_grant,
            exists (select 1 from client_access_grants g where g.manager_id = $1 and g.revoked_at is null
                      and g.used_at is null and g.one_time and g.client_id = c.id) as one_time
       from clients c where c.id = $2`,
    [ctx.user.id, clientId],
  );
  const r = rows[0];
  if (!r) return null;
  // Своя заявка: автор видит её и может поправить до решения главного менеджера.
  if (r.status !== 'active') return r.requester ? { level: r.status === 'pending' ? 'edit' : 'view', source: 'own' } : null;
  if (r.responsible) return { level: 'edit', source: 'own' };
  if (r.edit_grant) return { level: 'edit', source: 'grant' };
  if (r.branch) return { level: 'work', source: 'branch' };
  if (r.view_grant) return { level: 'view', source: 'grant' };
  if (r.one_time) return { level: 'view', source: 'one_time' };
  return null;
}

/** Требует уровень не ниже need. Невидимый клиент — «не найдено», видимый без прав — «нет прав». */
export async function requireAccess(
  pool: Pool,
  ctx: AuthContext,
  clientId: string,
  need: AccessLevel,
): Promise<ResolvedAccess> {
  const access = await resolveAccess(pool, ctx, clientId);
  if (!access) throw Errors.notFound();
  if (RANK[access.level] < RANK[need]) throw Errors.forbidden();
  return access;
}

export function atLeast(level: AccessLevel, need: AccessLevel): boolean {
  return RANK[level] >= RANK[need];
}

/**
 * Можно ли оформить клиенту заказ (К3-2): свой клиент, свой филиал, доступ «с изменением»,
 * руководитель — или разовое разрешение главного менеджера. Доступ «только просмотр» — нет.
 */
export function canOrder(access: ResolvedAccess): boolean {
  return atLeast(access.level, 'work') || access.source === 'one_time';
}

/**
 * Для шага «Заказы»: проверка права оформить заказ. Разовое разрешение (К3-2) нужно погасить
 * в той же транзакции, что и создание заказа: client_access_grants.used_at = now().
 */
export async function requireOrderAccess(pool: Pool, ctx: AuthContext, clientId: string): Promise<ResolvedAccess> {
  const access = await requireAccess(pool, ctx, clientId, 'view');
  if (!canOrder(access)) throw Errors.forbidden();
  return access;
}
