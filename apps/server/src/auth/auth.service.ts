import { Inject, Injectable } from '@nestjs/common';
import { isLocale, isRole, type Locale, type Me } from '@mars/shared';
import { and, count, eq, gt, isNull, lt, ne, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { Errors } from '../common/errors';
import { APP_ENV } from '../config/config.module';
import type { Env } from '../config/env';
import type { Database } from '../db/client';
import { DB } from '../db/db.tokens';
import type { Executor } from '../db/db.types';
import { loginAttempts, sessions, users } from '../db/schema';
import type { AuthContext } from './auth.decorators';
import { hashPassword, needsRehash, passwordProblem, verifyPassword } from './password';
import { newSessionToken, tokenHash } from './session-cookie';

type UserRow = typeof users.$inferSelect;

export interface LoginResult {
  token: string;
  maxAgeMs: number;
  me: Me;
}

export function toMe(u: Pick<UserRow, 'id' | 'login' | 'fullName' | 'role' | 'staffAdmin' | 'locale' | 'mustChangePassword'>, deputyUntil: Date | null = null): Me {
  if (!isRole(u.role) || !isLocale(u.locale)) throw new Error(`Повреждённая запись сотрудника ${u.id}`);
  return {
    id: u.id,
    login: u.login,
    fullName: u.fullName,
    role: u.role,
    staffAdmin: u.staffAdmin,
    locale: u.locale,
    mustChangePassword: u.mustChangePassword,
    deputyUntil: deputyUntil ? deputyUntil.toISOString() : null,
  };
}

/** Как часто обновлять время последней работы в сеансе (чтобы не писать в базу на каждый запрос). */
const TOUCH_EVERY_MS = 60_000;

@Injectable()
export class AuthService {
  /** Отпечаток для несуществующего логина: проверка занимает столько же времени, что и настоящая. */
  private dummyHash: Promise<string>;

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(APP_ENV) private readonly env: Env,
    private readonly audit: AuditService,
  ) {
    this.dummyHash = hashPassword('mars-paper-dummy-password', env.PASSWORD_SCRYPT_LOG_N);
  }

  get lockMs(): number {
    return this.env.AUTH_LOCK_MINUTES * 60_000;
  }

  hash(password: string): Promise<string> {
    return hashPassword(password, this.env.PASSWORD_SCRYPT_LOG_N);
  }

  // ---------- Вход ----------

  async login(loginRaw: string, password: string, ip: string | null, userAgent: string | null): Promise<LoginResult> {
    const login = loginRaw.trim().toLowerCase();
    const now = new Date();

    // 1. Защита от подбора с одного адреса: много неудач за окно — отказ всем входам с него.
    if (ip) {
      const since = new Date(now.getTime() - this.lockMs);
      const [row] = await this.db
        .select({ n: count() })
        .from(loginAttempts)
        .where(and(eq(loginAttempts.ip, ip), eq(loginAttempts.success, false), gt(loginAttempts.at, since)));
      if ((row?.n ?? 0) >= this.env.AUTH_MAX_FAILED_PER_IP) {
        throw Errors.tooManyAttempts(this.env.AUTH_LOCK_MINUTES * 60);
      }
    }

    const [user] = await this.db.select().from(users).where(eq(users.login, login)).limit(1);

    // 2. Нет такого логина: та же задержка, что у настоящей проверки, и тот же ответ.
    if (!user) {
      await verifyPassword(password, await this.dummyHash);
      await this.recordAttempt(login, ip, false);
      await this.audit.write(this.db, {
        actorId: null,
        action: 'auth.login_failed',
        newValues: { login },
        reason: 'unknown_login',
        ip,
      });
      throw Errors.invalidCredentials();
    }

    // 3. Вход во временно закрытую учётную запись — пароль даже не проверяется.
    if (user.lockedUntil && user.lockedUntil > now) {
      await this.recordAttempt(login, ip, false);
      throw Errors.tooManyAttempts(Math.ceil((user.lockedUntil.getTime() - now.getTime()) / 1000));
    }

    const ok = await verifyPassword(password, user.passwordHash);
    if (!ok) {
      await this.recordAttempt(login, ip, false);
      const locked = await this.registerFailure(user.id, ip, 'wrong_password');
      if (locked) throw Errors.tooManyAttempts(this.env.AUTH_LOCK_MINUTES * 60);
      throw Errors.invalidCredentials();
    }

    // 4. Пароль верный, но сотрудник заблокирован.
    if (user.status !== 'active') {
      await this.recordAttempt(login, ip, false);
      await this.audit.write(this.db, {
        actorId: user.id,
        action: 'auth.login_blocked_account',
        objectType: 'user',
        objectId: user.id,
        ip,
      });
      throw Errors.blocked();
    }

    // 5. Успешный вход.
    const token = newSessionToken();
    const maxAgeMs = this.env.SESSION_MAX_DAYS * 86_400_000;
    const rehash = needsRehash(user.passwordHash, this.env.PASSWORD_SCRYPT_LOG_N) ? await this.hash(password) : null;
    await this.db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({
          failedAttempts: 0,
          lockedUntil: null,
          lastLoginAt: now,
          ...(rehash ? { passwordHash: rehash } : {}),
        })
        .where(eq(users.id, user.id));
      await tx.insert(sessions).values({
        userId: user.id,
        tokenHash: tokenHash(token),
        expiresAt: new Date(now.getTime() + maxAgeMs),
        ip,
        userAgent: userAgent?.slice(0, 300) ?? null,
      });
      await tx.insert(loginAttempts).values({ login, ip, success: true });
      await this.audit.write(tx, { actorId: user.id, action: 'auth.login', objectType: 'user', objectId: user.id, ip });
    });
    return { token, maxAgeMs, me: toMe(user, await this.deputyUntil(user.id)) };
  }

  private async recordAttempt(login: string, ip: string | null, success: boolean): Promise<void> {
    await this.db.insert(loginAttempts).values({ login: login.slice(0, 64), ip, success });
  }

  /**
   * Неудачная проверка пароля сотрудника (вход или подтверждение действия).
   * Счётчик увеличивается одной командой базы — одновременные попытки не теряются.
   * При достижении предела вход закрывается на AUTH_LOCK_MINUTES и все сеансы завершаются.
   * Возвращает true, если учётная запись только что закрыта.
   */
  async registerFailure(userId: string, ip: string | null, reason: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(users)
        .set({ failedAttempts: sql`${users.failedAttempts} + 1` })
        .where(eq(users.id, userId))
        .returning({ failed: users.failedAttempts });
      await this.audit.write(tx, {
        actorId: null,
        action: 'auth.login_failed',
        objectType: 'user',
        objectId: userId,
        reason,
        ip,
      });
      if ((row?.failed ?? 0) < this.env.AUTH_MAX_FAILED) return false;
      await tx
        .update(users)
        .set({ failedAttempts: 0, lockedUntil: new Date(Date.now() + this.lockMs) })
        .where(eq(users.id, userId));
      await this.revokeAll(tx, userId, 'locked');
      await this.audit.write(tx, {
        actorId: null,
        action: 'auth.locked',
        objectType: 'user',
        objectId: userId,
        newValues: { minutes: this.env.AUTH_LOCK_MINUTES },
        ip,
      });
      return true;
    });
  }

  /**
   * Повторное подтверждение личности паролем перед важным действием (№149):
   * создание сотрудника, изменение прав, блокировка, сброс пароля.
   */
  async confirmPassword(userId: string, password: string, ip: string | null): Promise<void> {
    const [user] = await this.db
      .select({ hash: users.passwordHash, lockedUntil: users.lockedUntil })
      .from(users)
      .where(eq(users.id, userId));
    if (!user) throw Errors.unauthenticated();
    if (user.lockedUntil && user.lockedUntil > new Date()) throw Errors.unauthenticated();
    if (await verifyPassword(password, user.hash)) return;
    const locked = await this.registerFailure(userId, ip, 'wrong_confirmation');
    throw locked ? Errors.unauthenticated() : Errors.confirmFailed();
  }

  // ---------- Сеансы ----------

  /** Находит действующий сеанс по ключу из cookie. Заблокированный сотрудник сразу теряет доступ. */
  async resolveSession(token: string): Promise<AuthContext | null> {
    const now = new Date();
    const idleSince = new Date(now.getTime() - this.env.SESSION_IDLE_HOURS * 3_600_000);
    const [row] = await this.db
      .select({ s: sessions, u: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(
        and(
          eq(sessions.tokenHash, tokenHash(token)),
          isNull(sessions.revokedAt),
          gt(sessions.expiresAt, now),
          gt(sessions.lastSeenAt, idleSince),
          eq(users.status, 'active'),
        ),
      )
      .limit(1);
    if (!row) return null;
    if (now.getTime() - row.s.lastSeenAt.getTime() > TOUCH_EVERY_MS) {
      await this.db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, row.s.id));
    }
    return { sessionId: row.s.id, user: toMe(row.u, await this.deputyUntil(row.u.id)) };
  }

  /** Действующее назначение временным заместителем заведующего складом (№22, У9-23): до какого момента. */
  async deputyUntil(userId: string): Promise<Date | null> {
    const { rows } = await this.db.execute<{ until: string | null }>(sql`
      select max(ends_at) as until from delegations
       where user_id = ${userId} and revoked_at is null and starts_at <= now() and ends_at > now()`);
    return rows[0]?.until ? new Date(rows[0].until) : null;
  }

  async logout(ctx: AuthContext, ip: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(sessions)
        .set({ revokedAt: new Date(), revokeReason: 'logout' })
        .where(and(eq(sessions.id, ctx.sessionId), isNull(sessions.revokedAt)));
      await this.audit.write(tx, { actorId: ctx.user.id, action: 'auth.logout', ip });
    });
  }

  /** Завершает все сеансы сотрудника (кроме указанного). Возвращает число завершённых. */
  async revokeAll(exec: Executor, userId: string, reason: string, exceptSessionId?: string): Promise<number> {
    const rows = await exec
      .update(sessions)
      .set({ revokedAt: new Date(), revokeReason: reason })
      .where(
        and(
          eq(sessions.userId, userId),
          isNull(sessions.revokedAt),
          exceptSessionId ? ne(sessions.id, exceptSessionId) : undefined,
        ),
      )
      .returning({ id: sessions.id });
    return rows.length;
  }

  async revokeOtherSessions(ctx: AuthContext, ip: string | null): Promise<number> {
    return this.db.transaction(async (tx) => {
      const n = await this.revokeAll(tx, ctx.user.id, 'user_revoked_others', ctx.sessionId);
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'auth.sessions_revoked',
        objectType: 'user',
        objectId: ctx.user.id,
        newValues: { sessions: n },
        ip,
      });
      return n;
    });
  }

  // ---------- Профиль ----------

  /** Смена своего пароля. Остальные сеансы завершаются: украденный ключ перестаёт работать. */
  async changePassword(ctx: AuthContext, current: string, next: string, ip: string | null): Promise<Me> {
    const [user] = await this.db.select().from(users).where(eq(users.id, ctx.user.id));
    if (!user) throw Errors.unauthenticated();
    if (!(await verifyPassword(current, user.passwordHash))) {
      const locked = await this.registerFailure(user.id, ip, 'wrong_current_password');
      throw locked ? Errors.unauthenticated() : Errors.confirmFailed();
    }
    const problem = passwordProblem(next, user.login);
    if (problem) throw Errors.weakPassword(problem);
    if (await verifyPassword(next, user.passwordHash)) throw Errors.weakPassword('same_as_old');
    const hash = await this.hash(next);
    return this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(users)
        .set({ passwordHash: hash, mustChangePassword: false, passwordChangedAt: new Date(), updatedAt: new Date() })
        .where(eq(users.id, user.id))
        .returning();
      const n = await this.revokeAll(tx, user.id, 'password_changed', ctx.sessionId);
      await this.audit.write(tx, {
        actorId: user.id,
        action: 'auth.password_changed',
        objectType: 'user',
        objectId: user.id,
        newValues: { otherSessionsEnded: n, wasTemporary: user.mustChangePassword },
        ip,
      });
      return toMe(updated!, await this.deputyUntil(updated!.id));
    });
  }

  /** Язык сохраняется в профиле сотрудника (К-4) и действует на всех его устройствах. */
  async setLocale(ctx: AuthContext, locale: Locale, ip: string | null): Promise<Me> {
    return this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(users)
        .set({ locale, updatedAt: new Date() })
        .where(eq(users.id, ctx.user.id))
        .returning();
      if (ctx.user.locale !== locale) {
        await this.audit.write(tx, {
          actorId: ctx.user.id,
          action: 'profile.locale_changed',
          objectType: 'user',
          objectId: ctx.user.id,
          oldValues: { locale: ctx.user.locale },
          newValues: { locale },
          ip,
        });
      }
      return toMe(updated!, await this.deputyUntil(updated!.id));
    });
  }

  /** Обслуживание: удаляет старые записи попыток входа (журнал действий не трогается). */
  async pruneAttempts(): Promise<void> {
    await this.db.delete(loginAttempts).where(lt(loginAttempts.at, new Date(Date.now() - 30 * 86_400_000)));
  }
}
