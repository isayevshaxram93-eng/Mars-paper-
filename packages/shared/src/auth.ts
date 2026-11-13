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
  /** Временный заместитель заведующего складом до этого момента (№22, У9-23); нет назначения — null. */
  deputyUntil: string | null;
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
  'DUPLICATE',
  'NAME_MATCH',
  'NOT_ENOUGH',
  'CONFLICT',
  'BAD_REQUEST',
  'NOT_PAID',
  // Шаг 9: накладные и документы
  'SELF_CONFIRM',
  'IN_WAYBILL',
  'WHOLE_ONLY',
  'NOT_READY',
  'PDF_UNAVAILABLE',
  'BACKUP_FAILED',
  // Новый расчёт (docs/20)
  'NO_CUT_PRICE',
  'REQUISITES_MISSING',
  'DUPLICATE_LINE',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ApiErrorBody {
  code: ErrorCode;
  message: string;
  retryAfterSec?: number;
  fields?: Record<string, string>;
  /** Найденные дубли клиента (код DUPLICATE, №88). */
  duplicates?: import("./clients").DuplicateMatch[];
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
  'client.requested',
  'client.created',
  'client.confirmed',
  'client.rejected',
  'client.updated',
  'client.transferred',
  'client.branch_added',
  'client.branch_updated',
  'client.branch_archived',
  'client.contact_added',
  'client.contact_updated',
  'client.contact_removed',
  'client.driver_added',
  'client.driver_updated',
  'client.driver_removed',
  'client.call_logged',
  'client.access_requested',
  'client.access_decided',
  'client.access_granted',
  'client.access_revoked',
  'catalog.product_created',
  'catalog.product_state',
  'catalog.format_added',
  'catalog.format_state',
  'catalog.price_set',
  'catalog.price_mass_changed',
  'stock.receipt_created',
  'stock.receipt_cancelled',
  'stock.receipt_confirmed',
  'stock.roll_taken',
  'stock.roll_returned',
  'stock.reserved',
  'stock.reservation_extended',
  'stock.reservation_cancelled',
  'stock.issued',
  'stock.correction_requested',
  'stock.correction_confirmed',
  'stock.correction_rejected',
  'order.created',
  'order.updated',
  'order.cancelled',
  'order.cancel_started',
  'order.close_started',
  'order.rolls_reported',
  'order.to_workshop',
  'order.from_workshop',
  'order.weighed',
  'order.approval_decided',
  'order.change_requested',
  'order.change_decided',
  'order.extended',
  'order.unit_swapped',
  'order.issued',
  'order.fact_reported',
  'order.weight_confirmed',
  'order.count_agreed',
  'stock.sheet_batch_received',
  'settings.changed',
  'finance.payment_received',
  'finance.payment_cancelled',
  'finance.refund_requested',
  'finance.refund_decided',
  'finance.refund_paid',
  'finance.refund_reversed',
  'finance.refund_cancelled',
  'finance.credit_set',
  'order.credit_requested',
  'order.credit_decided',
  'order.batches_reserved',
  'order.closed',
  'order.close_requested',
  'order.close_decided',
  'delegation.assigned',
  'delegation.revoked',
  'waybill.created',
  'waybill.returned',
  'waybill.cancelled',
  'waybill.issued',
  'waybill.blocked',
  'waybill.correction_requested',
  'waybill.correction_decided',
  'invoice.created',
  'invoice.updated',
  'invoice.cancelled',
  'client.reminder_opened',
  'report.exported',
  'backup.created',
  'backup.failed',
  'backup.verified',
  'pricelist.exported',
  'order.repriced',
  'order.pricing_reviewed',
  'stock.sheet_batch_weighed',
  'stock.client_rolls_reported',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];
