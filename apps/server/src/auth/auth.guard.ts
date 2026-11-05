import { HttpStatus, Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { hasPermission, type Permission } from '@mars/shared';
import { AppError, Errors } from '../common/errors';
import { APP_ENV } from '../config/config.module';
import type { Env } from '../config/env';
import {
  ALLOW_PW_CHANGE_KEY,
  PERMISSION_KEY,
  PUBLIC_KEY,
  type AuthedRequest,
} from './auth.decorators';
import { AuthService } from './auth.service';
import { readSessionToken } from './session-cookie';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const CSRF_HEADER = 'x-mars-request';

/**
 * Проверка каждого запроса к серверу (архитектура, п. 4.6 «Права на сервере»):
 * 1) изменяющие запросы принимаются только от самой программы (защита от подделки запроса с чужого сайта);
 * 2) все адреса закрыты, кроме отмеченных @Public();
 * 3) сотрудник с временным паролем может только сменить пароль;
 * 4) право из таблицы раздела 8 ТЗ проверяется по роли, взятой из базы в момент запроса.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
    @Inject(APP_ENV) private readonly env: Env,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const targets = [context.getHandler(), context.getClass()];

    if (!SAFE_METHODS.has(req.method) && req.headers[CSRF_HEADER] !== '1') {
      throw new AppError(HttpStatus.FORBIDDEN, 'FORBIDDEN', 'Запрос не от программы Mars Paper');
    }

    const token = readSessionToken(req, this.env.COOKIE_SECURE);
    if (token) req.auth = (await this.auth.resolveSession(token)) ?? undefined;

    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;
    if (!req.auth) throw Errors.unauthenticated();

    if (req.auth.user.mustChangePassword && !this.reflector.getAllAndOverride<boolean>(ALLOW_PW_CHANGE_KEY, targets)) {
      throw Errors.passwordChangeRequired();
    }

    const anyOf = this.reflector.getAllAndOverride<Permission[] | undefined>(PERMISSION_KEY, targets);
    if (anyOf && !anyOf.some((p) => hasPermission(req.auth!.user, p))) throw Errors.forbidden();
    return true;
  }
}
