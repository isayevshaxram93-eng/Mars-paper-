import type { Locale } from './locales';
import type { Role } from './roles';

/** Сотрудник, вошедший в программу (ответ /api/auth/me). */
export interface Me {
  id: string;
  login: string;
  fullName: string;
  role: Role;
  staffAdmin: boolean;
  locale: Locale;
  mustChangePassword: boolean;
}

export type StaffStatus = 'active' | 'blocked';

/** Строка списка сотрудников. */
export interface StaffMember {
  id: string;
  login: string;
  fullName: string;
  phone: string | null;
  role: Role;
  staffAdmin: boolean;
  status: StaffStatus;
  locale: Locale;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

/** Запись журнала действий. */
export interface AuditEntry {
  id: string;
  at: string;
  actorId: string | null;
  actorName: string | null;
  action: string;
  objectType: string | null;
  objectId: string | null;
  objectName: string | null;
  details: Record<string, unknown> | null;
  ip: string | null;
}

/** Коды ошибок сервера — интерфейс показывает по ним понятный текст на языке сотрудника. */
export const ERROR_CODES = [
  'UNAUTHENTICATED',
  'INVALID_CREDENTIALS',
  'TOO_MANY_ATTEMPTS',
  'ACCOUNT_BLOCKED',
  'PASSWORD_CHANGE_REQUIRED',
  'FORBIDDEN',
  'CONFIRM_FAILED',
  'VALIDATION',
  'WEAK_PASSWORD',
  'LOGIN_TAKEN',
  'NOT_FOUND',
  'BAD_REQUEST',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ApiErrorBody {
  code: ErrorCode;
  message: string;
  retryAfterSec?: number;
  fields?: Record<string, string>;
}

/** Правила логина: латинские строчные буквы, цифры, точка, дефис, подчёркивание; 3–32 знака. */
export const LOGIN_PATTERN = /^[a-z0-9][a-z0-9._-]{2,31}$/;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

/** Действия, которые записываются в журнал (№83). У каждого есть подпись на RU и UZ. */
export const AUDIT_ACTIONS = [
  'system.owner_created',
  'auth.login',
  'auth.login_failed',
  'auth.login_blocked_account',
  'auth.locked',
  'auth.logout',
  'auth.password_changed',
  'auth.sessions_revoked',
  'staff.created',
  'staff.updated',
  'staff.blocked',
  'staff.unblocked',
  'staff.password_reset',
  'profile.locale_changed',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];
