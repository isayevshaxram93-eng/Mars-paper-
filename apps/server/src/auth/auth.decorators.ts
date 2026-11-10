import { createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common';
import type { Locale, Permission, Role } from '@mars/shared';
import type { Request } from 'express';

export const PUBLIC_KEY = 'mars:public';
export const PERMISSION_KEY = 'mars:permission';
export const ALLOW_PW_CHANGE_KEY = 'mars:allow-password-change';

/** Адрес открыт без входа (вход, проверка состояния). Всё остальное закрыто по умолчанию. */
export const Public = () => SetMetadata(PUBLIC_KEY, true);

/** Адрес требует любого из прав таблицы раздела 8 ТЗ. Проверяется на сервере при каждом запросе. */
export const RequirePermission = (...anyOf: Permission[]) => SetMetadata(PERMISSION_KEY, anyOf);

/** Адрес доступен и тому, кто ещё не сменил временный пароль (смена пароля, выход, язык). */
export const AllowDuringPasswordChange = () => SetMetadata(ALLOW_PW_CHANGE_KEY, true);

/** Вошедший сотрудник и его сеанс — данные из базы на момент запроса. */
export interface AuthContext {
  sessionId: string;
  user: {
    id: string;
    login: string;
    fullName: string;
    role: Role;
    staffAdmin: boolean;
    locale: Locale;
    mustChangePassword: boolean;
    /** Временный заместитель заведующего складом до этого момента (№22, У9-23). */
    deputyUntil: string | null;
  };
}

export type AuthedRequest = Request & { auth?: AuthContext };

export const CurrentAuth = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthContext => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();
  if (!req.auth) throw new Error('CurrentAuth без входа: адрес должен быть закрыт');
  return req.auth;
});

/** Адрес клиента (за прокси — из X-Forwarded-For, если включено TRUST_PROXY). */
export const ClientIp = createParamDecorator((_: unknown, ctx: ExecutionContext): string | null => {
  return ctx.switchToHttp().getRequest<Request>().ip ?? null;
});
