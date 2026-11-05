import { Inject, Injectable } from '@nestjs/common';
import {
  canManageStaffMember,
  isLocale,
  isRole,
  type Locale,
  type Role,
  type StaffMember,
} from '@mars/shared';
import { asc, eq } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { AuthService } from '../auth/auth.service';
import { generateTempPassword } from '../auth/password';
import { Errors } from '../common/errors';
import type { Database } from '../db/client';
import { DB } from '../db/db.tokens';
import { users } from '../db/schema';

type UserRow = typeof users.$inferSelect;

export function toStaff(u: UserRow): StaffMember {
  if (!isRole(u.role) || !isLocale(u.locale)) throw new Error(`Повреждённая запись сотрудника ${u.id}`);
  return {
    id: u.id,
    login: u.login,
    fullName: u.fullName,
    phone: u.phone,
    role: u.role,
    staffAdmin: u.staffAdmin,
    status: u.status === 'blocked' ? 'blocked' : 'active',
    locale: u.locale,
    mustChangePassword: u.mustChangePassword,
    lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
    createdAt: u.createdAt.toISOString(),
  };
}

export interface CreateStaffInput {
  login: string;
  fullName: string;
  phone: string | null;
  role: Role;
  staffAdmin: boolean;
  locale: Locale;
}

export interface UpdateStaffInput {
  fullName?: string;
  phone?: string | null;
  role?: Role;
  staffAdmin?: boolean;
}

/** Поля, изменения которых записываются в журнал (без пароля и служебных счётчиков). */
const AUDITED: Array<keyof UserRow> = ['fullName', 'phone', 'role', 'staffAdmin', 'status'];

/**
 * Сотрудники (ТЗ 1.1: №149–150, В-22, раздел 8).
 * - Создают и меняют: владелец и уполномоченный главный менеджер.
 * - Владельца через этот раздел не меняет никто; роль «Владелец» не назначается.
 * - Полномочие «управлять сотрудниками» главному менеджеру даёт только владелец.
 * - Каждое действие требует повторного ввода своего пароля (№149) и пишется в журнал.
 * - Сотрудники не удаляются: уволенного блокируют, история сохраняется (№27).
 */
@Injectable()
export class StaffService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  async list(): Promise<StaffMember[]> {
    const rows = await this.db.select().from(users).orderBy(asc(users.fullName));
    return rows.map(toStaff);
  }

  private async load(id: string): Promise<UserRow> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw Errors.notFound();
    const [row] = await this.db.select().from(users).where(eq(users.id, id));
    if (!row) throw Errors.notFound();
    return row;
  }

  private assertCanManage(ctx: AuthContext, target: Pick<UserRow, 'id' | 'role'>): void {
    if (!isRole(target.role) || !canManageStaffMember(ctx.user, { id: target.id, role: target.role })) {
      throw Errors.forbidden();
    }
  }

  /**
   * Полномочие управлять сотрудниками бывает только у главного менеджера,
   * выдаёт и снимает его только владелец (В-22). Возвращает итоговое значение.
   */
  private resolveStaffAdmin(ctx: AuthContext, role: Role, requested: boolean | undefined, was: boolean): boolean {
    if (requested && role !== 'chief_manager') throw Errors.badRequest('Полномочие только для главного менеджера');
    const next = role === 'chief_manager' ? (requested ?? was) : false;
    if (next !== was && ctx.user.role !== 'owner') throw Errors.forbidden();
    return next;
  }

  async create(
    ctx: AuthContext,
    input: CreateStaffInput,
    confirmPassword: string,
    ip: string | null,
  ): Promise<{ member: StaffMember; temporaryPassword: string }> {
    if ((input.role as string) === 'owner') throw Errors.forbidden();
    const staffAdmin = this.resolveStaffAdmin(ctx, input.role, input.staffAdmin, false);
    await this.auth.confirmPassword(ctx.user.id, confirmPassword, ip);

    const login = input.login.trim().toLowerCase();
    const [exists] = await this.db.select({ id: users.id }).from(users).where(eq(users.login, login));
    if (exists) throw Errors.loginTaken();

    const temporaryPassword = generateTempPassword();
    const passwordHash = await this.auth.hash(temporaryPassword);
    const member = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(users)
        .values({
          login,
          fullName: input.fullName.trim(),
          phone: input.phone?.trim() || null,
          role: input.role,
          staffAdmin,
          locale: input.locale,
          passwordHash,
          mustChangePassword: true,
          createdBy: ctx.user.id,
        })
        .returning();
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'staff.created',
        objectType: 'user',
        objectId: row!.id,
        newValues: { login, fullName: row!.fullName, role: row!.role, staffAdmin: row!.staffAdmin },
        ip,
      });
      return toStaff(row!);
    }).catch((err: unknown) => {
      // Два одновременных создания с одним логином: второе получает понятный отказ.
      if ((err as { cause?: { code?: string } })?.cause?.code === '23505' || (err as { code?: string })?.code === '23505') {
        throw Errors.loginTaken();
      }
      throw err;
    });
    return { member, temporaryPassword };
  }

  async update(
    ctx: AuthContext,
    id: string,
    input: UpdateStaffInput,
    confirmPassword: string,
    ip: string | null,
  ): Promise<StaffMember> {
    const before = await this.load(id);
    this.assertCanManage(ctx, before);
    const role = input.role ?? (before.role as Role);
    if ((role as string) === 'owner') throw Errors.forbidden();
    // При смене роли с главного менеджера полномочие снимается — это тоже решение владельца.
    const staffAdmin = this.resolveStaffAdmin(ctx, role, input.staffAdmin, before.staffAdmin);
    await this.auth.confirmPassword(ctx.user.id, confirmPassword, ip);

    const next = {
      fullName: input.fullName?.trim() ?? before.fullName,
      phone: input.phone === undefined ? before.phone : input.phone?.trim() || null,
      role,
      staffAdmin,
    };
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(users)
        .set({ ...next, updatedAt: new Date() })
        .where(eq(users.id, id))
        .returning();
      const { oldValues, newValues } = diff(before, row!);
      if (Object.keys(newValues).length > 0) {
        await this.audit.write(tx, {
          actorId: ctx.user.id,
          action: 'staff.updated',
          objectType: 'user',
          objectId: id,
          oldValues,
          newValues,
          ip,
        });
      }
      return toStaff(row!);
    });
  }

  /** Блокировка: все сеансы сотрудника завершаются сразу (№149). */
  async setBlocked(
    ctx: AuthContext,
    id: string,
    blocked: boolean,
    reason: string | null,
    confirmPassword: string,
    ip: string | null,
  ): Promise<StaffMember> {
    const before = await this.load(id);
    this.assertCanManage(ctx, before);
    await this.auth.confirmPassword(ctx.user.id, confirmPassword, ip);
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(users)
        .set({ status: blocked ? 'blocked' : 'active', updatedAt: new Date() })
        .where(eq(users.id, id))
        .returning();
      const ended = blocked ? await this.auth.revokeAll(tx, id, 'blocked') : 0;
      if (before.status !== row!.status) {
        await this.audit.write(tx, {
          actorId: ctx.user.id,
          action: blocked ? 'staff.blocked' : 'staff.unblocked',
          objectType: 'user',
          objectId: id,
          oldValues: { status: before.status },
          newValues: { status: row!.status, ...(blocked ? { sessionsEnded: ended } : {}) },
          reason: reason ?? undefined,
          ip,
        });
      }
      return toStaff(row!);
    });
  }

  /**
   * Сброс пароля (№150): новый временный пароль, обязательная смена при входе,
   * старый пароль и все сеансы недействительны, временная блокировка входа снимается.
   */
  async resetPassword(
    ctx: AuthContext,
    id: string,
    confirmPassword: string,
    ip: string | null,
  ): Promise<{ member: StaffMember; temporaryPassword: string }> {
    const before = await this.load(id);
    this.assertCanManage(ctx, before);
    await this.auth.confirmPassword(ctx.user.id, confirmPassword, ip);
    const temporaryPassword = generateTempPassword();
    const passwordHash = await this.auth.hash(temporaryPassword);
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(users)
        .set({
          passwordHash,
          mustChangePassword: true,
          passwordChangedAt: new Date(),
          failedAttempts: 0,
          lockedUntil: null,
          updatedAt: new Date(),
        })
        .where(eq(users.id, id))
        .returning();
      const ended = await this.auth.revokeAll(tx, id, 'password_reset');
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'staff.password_reset',
        objectType: 'user',
        objectId: id,
        newValues: { sessionsEnded: ended },
        ip,
      });
      return { member: toStaff(row!), temporaryPassword };
    });
  }
}

function diff(before: UserRow, after: UserRow) {
  const oldValues: Record<string, unknown> = {};
  const newValues: Record<string, unknown> = {};
  for (const key of AUDITED) {
    if (before[key] !== after[key]) {
      oldValues[key] = before[key];
      newValues[key] = after[key];
    }
  }
  return { oldValues, newValues };
}
