import type {
  ApiErrorBody,
  AuditEntry,
  ErrorCode,
  HealthReport,
  Locale,
  Me,
  Role,
  StaffMember,
} from '@mars/shared';

/** Ошибка сервера с кодом — по коду интерфейс показывает текст на языке сотрудника. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | 'NETWORK',
    readonly body: Partial<ApiErrorBody> = {},
  ) {
    super(body.message ?? code);
  }
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      signal,
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        // Сервер принимает изменяющие запросы только с этим заголовком (защита от подделки запроса).
        ...(method !== 'GET' ? { 'X-Mars-Request': '1' } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new ApiError(0, 'NETWORK');
  }
  if (res.status === 204) return undefined as T;
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const b = data as Partial<ApiErrorBody>;
    // Ответ без кода от прокси или упавшего сервера — это сбой связи, а не ошибка в данных.
    throw new ApiError(res.status, b.code ?? (res.status >= 500 ? 'NETWORK' : 'BAD_REQUEST'), b);
  }
  return data as T;
}

/** Запрос состояния сервера и базы. 503 — сервер жив, но база не отвечает. */
export async function fetchHealth(signal?: AbortSignal): Promise<HealthReport> {
  const res = await fetch('/api/health', { signal, headers: { Accept: 'application/json' } });
  if (res.ok || res.status === 503) return (await res.json()) as HealthReport;
  throw new Error(`HTTP ${res.status}`);
}

export const api = {
  /** Текущий сотрудник или null, если вход не выполнен. */
  me: async (signal?: AbortSignal): Promise<Me | null> => {
    try {
      return await call<Me>('GET', '/auth/me', undefined, signal);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return null;
      throw err;
    }
  },
  login: (login: string, password: string) => call<Me>('POST', '/auth/login', { login, password }),
  logout: () => call<void>('POST', '/auth/logout'),
  changePassword: (currentPassword: string, newPassword: string) =>
    call<Me>('POST', '/auth/password', { currentPassword, newPassword }),
  setLocale: (locale: Locale) => call<Me>('PUT', '/auth/locale', { locale }),
  revokeOtherSessions: () => call<{ ended: number }>('POST', '/auth/sessions/revoke-others'),

  staff: (signal?: AbortSignal) => call<StaffMember[]>('GET', '/staff', undefined, signal),
  createStaff: (body: {
    login: string;
    fullName: string;
    phone: string | null;
    role: Role;
    staffAdmin: boolean;
    locale: Locale;
    confirmPassword: string;
  }) => call<{ member: StaffMember; temporaryPassword: string }>('POST', '/staff', body),
  updateStaff: (
    id: string,
    body: { fullName?: string; phone?: string | null; role?: Role; staffAdmin?: boolean; confirmPassword: string },
  ) => call<StaffMember>('PATCH', `/staff/${id}`, body),
  setStaffBlocked: (id: string, blocked: boolean, confirmPassword: string, reason?: string) =>
    call<StaffMember>('POST', `/staff/${id}/status`, { blocked, confirmPassword, reason: reason || undefined }),
  resetStaffPassword: (id: string, confirmPassword: string) =>
    call<{ member: StaffMember; temporaryPassword: string }>('POST', `/staff/${id}/reset-password`, {
      confirmPassword,
    }),

  audit: (before?: string, signal?: AbortSignal) =>
    call<AuditEntry[]>('GET', `/audit?limit=50${before ? `&before=${before}` : ''}`, undefined, signal),
};
