import { HttpException, HttpStatus } from '@nestjs/common';
import type { ApiErrorBody, ErrorCode } from '@mars/shared';
import type { ZodType } from 'zod';

/**
 * Ошибка с кодом. Интерфейс показывает сотруднику текст на его языке по коду,
 * поле message — для журнала сервера и разработчика.
 */
export class AppError extends HttpException {
  constructor(status: HttpStatus, code: ErrorCode, message: string, extra: Partial<ApiErrorBody> = {}) {
    super({ code, message, ...extra } satisfies ApiErrorBody, status);
  }
}

export const Errors = {
  unauthenticated: () => new AppError(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Нужно войти в программу'),
  invalidCredentials: () =>
    new AppError(HttpStatus.UNAUTHORIZED, 'INVALID_CREDENTIALS', 'Неверный логин или пароль'),
  tooManyAttempts: (retryAfterSec: number) =>
    new AppError(HttpStatus.TOO_MANY_REQUESTS, 'TOO_MANY_ATTEMPTS', 'Слишком много неудачных попыток', {
      retryAfterSec,
    }),
  blocked: () => new AppError(HttpStatus.FORBIDDEN, 'ACCOUNT_BLOCKED', 'Учётная запись заблокирована'),
  passwordChangeRequired: () =>
    new AppError(HttpStatus.FORBIDDEN, 'PASSWORD_CHANGE_REQUIRED', 'Сначала смените временный пароль'),
  forbidden: () => new AppError(HttpStatus.FORBIDDEN, 'FORBIDDEN', 'Недостаточно прав'),
  confirmFailed: () =>
    new AppError(HttpStatus.FORBIDDEN, 'CONFIRM_FAILED', 'Пароль для подтверждения неверный'),
  weakPassword: (reason: string) =>
    new AppError(HttpStatus.BAD_REQUEST, 'WEAK_PASSWORD', reason, { fields: { newPassword: reason } }),
  loginTaken: () =>
    new AppError(HttpStatus.CONFLICT, 'LOGIN_TAKEN', 'Такой логин уже есть', { fields: { login: 'taken' } }),
  notFound: () => new AppError(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Не найдено'),
  badRequest: (message: string) => new AppError(HttpStatus.BAD_REQUEST, 'BAD_REQUEST', message),
};

/** Проверяет тело запроса по схеме; ошибки возвращаются по полям. */
export function parseBody<T>(schema: ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body ?? {});
  if (res.success) return res.data;
  const fields: Record<string, string> = {};
  for (const issue of res.error.issues) {
    const key = issue.path.join('.') || '_';
    fields[key] ??= issue.code;
  }
  throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Проверьте заполнение полей', { fields });
}
