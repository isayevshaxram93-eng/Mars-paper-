import { Body, Controller, Get, HttpCode, Inject, Post, Put, Req, Res } from '@nestjs/common';
import { LOCALES, PASSWORD_MAX, type Me } from '@mars/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { parseBody } from '../common/errors';
import { APP_ENV } from '../config/config.module';
import type { Env } from '../config/env';
import {
  AllowDuringPasswordChange,
  ClientIp,
  CurrentAuth,
  Public,
  type AuthContext,
} from './auth.decorators';
import { AuthService } from './auth.service';
import { clearSessionCookie, setSessionCookie } from './session-cookie';

const LoginBody = z.object({
  login: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(PASSWORD_MAX),
});
const PasswordBody = z.object({
  currentPassword: z.string().min(1).max(PASSWORD_MAX),
  newPassword: z.string().min(1).max(PASSWORD_MAX * 2),
});
const LocaleBody = z.object({ locale: z.enum(LOCALES) });

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    @Inject(APP_ENV) private readonly env: Env,
  ) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @ClientIp() ip: string | null,
  ): Promise<Me> {
    const { login, password } = parseBody(LoginBody, body);
    const result = await this.auth.login(login, password, ip, req.headers['user-agent'] ?? null);
    setSessionCookie(res, result.token, this.env.COOKIE_SECURE, result.maxAgeMs);
    res.setHeader('Cache-Control', 'no-store');
    return result.me;
  }

  @AllowDuringPasswordChange()
  @Post('logout')
  @HttpCode(204)
  async logout(
    @CurrentAuth() ctx: AuthContext,
    @Res({ passthrough: true }) res: Response,
    @ClientIp() ip: string | null,
  ): Promise<void> {
    await this.auth.logout(ctx, ip);
    clearSessionCookie(res, this.env.COOKIE_SECURE);
  }

  @AllowDuringPasswordChange()
  @Get('me')
  me(@CurrentAuth() ctx: AuthContext, @Res({ passthrough: true }) res: Response): Me {
    res.setHeader('Cache-Control', 'no-store');
    return ctx.user;
  }

  @AllowDuringPasswordChange()
  @Post('password')
  @HttpCode(200)
  async changePassword(
    @CurrentAuth() ctx: AuthContext,
    @Body() body: unknown,
    @ClientIp() ip: string | null,
  ): Promise<Me> {
    const { currentPassword, newPassword } = parseBody(PasswordBody, body);
    return this.auth.changePassword(ctx, currentPassword, newPassword, ip);
  }

  @AllowDuringPasswordChange()
  @Put('locale')
  async setLocale(
    @CurrentAuth() ctx: AuthContext,
    @Body() body: unknown,
    @ClientIp() ip: string | null,
  ): Promise<Me> {
    return this.auth.setLocale(ctx, parseBody(LocaleBody, body).locale, ip);
  }

  /** «Выйти на других устройствах» — например, если телефон потерян (№149). */
  @Post('sessions/revoke-others')
  @HttpCode(200)
  async revokeOthers(@CurrentAuth() ctx: AuthContext, @ClientIp() ip: string | null): Promise<{ ended: number }> {
    return { ended: await this.auth.revokeOtherSessions(ctx, ip) };
  }
}
