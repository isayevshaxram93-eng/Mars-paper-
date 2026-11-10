import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

/**
 * Техническая таблица Шага 1: служебные сведения об установке
 * (номер установки, дата создания базы).
 */
export const appMeta = pgTable('app_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Сотрудники (№149, В-22). Одна учётная запись — одна роль из семи (ТЗ 1.1, раздел 8).
 * Записи не удаляются: уволенного сотрудника блокируют, его история остаётся (№27),
 * а логин не передаётся новому сотруднику (№26).
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    login: text('login').notNull(),
    fullName: text('full_name').notNull(),
    phone: text('phone'),
    role: text('role').notNull(),
    /** Главный менеджер, уполномоченный владельцем управлять сотрудниками (В-22). */
    staffAdmin: boolean('staff_admin').notNull().default(false),
    locale: text('locale').notNull().default('ru'),
    status: text('status').notNull().default('active'),
    passwordHash: text('password_hash').notNull(),
    mustChangePassword: boolean('must_change_password').notNull().default(true),
    passwordChangedAt: timestamp('password_changed_at', { withTimezone: true }).notNull().defaultNow(),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by').references((): AnyPgColumn => users.id),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('users_login_key').on(t.login),
    // Владелец в программе один (ТЗ, раздел 2 «Роли»).
    uniqueIndex('users_single_owner').on(t.role).where(sql`${t.role} = 'owner'`),
    check(
      'users_role_check',
      sql`${t.role} in ('owner','chief_manager','manager','cashier','accountant','warehouse','cutter')`,
    ),
    check('users_status_check', sql`${t.status} in ('active','blocked')`),
    check('users_locale_check', sql`${t.locale} in ('ru','uz-Latn')`),
    check('users_login_check', sql`${t.login} ~ '^[a-z0-9][a-z0-9._-]{2,31}$'`),
    check('users_staff_admin_check', sql`not ${t.staffAdmin} or ${t.role} = 'chief_manager'`),
    check('users_full_name_check', sql`length(btrim(${t.fullName})) between 2 and 120`),
  ],
);

/**
 * Сеансы входа. В базе хранится не сам ключ сеанса, а его отпечаток SHA-256:
 * даже копия базы не позволяет войти под чужим именем.
 */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    tokenHash: bytea('token_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokeReason: text('revoke_reason'),
    ip: text('ip'),
    userAgent: text('user_agent'),
  },
  (t) => [uniqueIndex('sessions_token_hash_key').on(t.tokenHash), index('sessions_user_idx').on(t.userId)],
);

/** Попытки входа — для защиты от подбора пароля с одного адреса. Хранятся 30 дней. */
export const loginAttempts = pgTable(
  'login_attempts',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    login: text('login').notNull(),
    ip: text('ip'),
    success: boolean('success').notNull(),
  },
  (t) => [index('login_attempts_ip_at_idx').on(t.ip, t.at)],
);

/**
 * Журнал важных действий (№83). Только добавление: изменить или удалить запись
 * не может никто, это запрещено в самой базе (см. миграцию 0001).
 */
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    actorId: uuid('actor_id').references(() => users.id),
    action: text('action').notNull(),
    objectType: text('object_type'),
    objectId: text('object_id'),
    oldValues: jsonb('old_values').$type<Record<string, unknown>>(),
    newValues: jsonb('new_values').$type<Record<string, unknown>>(),
    reason: text('reason'),
    ip: text('ip'),
  },
  (t) => [index('audit_log_at_idx').on(t.at), index('audit_log_object_idx').on(t.objectType, t.objectId)],
);

// Клиенты (шаг 3) — отдельным файлом, чтобы схема оставалась читаемой.
export * from './schema.clients';

// Каталог и цены (шаг 4).
export * from './schema.catalog';

// Склад-минимум (шаг 5).
export * from './schema.stock';

// Заказы (шаг 6).
export * from './schema.orders';
export * from './schema.finance';

// Управление (шаг 9).
export * from './schema.management';
