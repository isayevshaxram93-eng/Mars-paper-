import { Body, Controller, Get, HttpCode, Param, Patch, Post, Res } from '@nestjs/common';
import { ASSIGNABLE_ROLES, LOCALES, LOGIN_PATTERN, PASSWORD_MAX, type Role, type StaffMember } from '@mars/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { ClientIp, CurrentAuth, RequirePermission, type AuthContext } from '../auth/auth.decorators';
import { parseBody } from '../common/errors';
import { StaffService } from './staff.service';

const confirm = z.string().min(1).max(PASSWORD_MAX);
const role = z.enum(ASSIGNABLE_ROLES as [Role, ...Role[]]);
const fullName = z.string().trim().min(2).max(120);
const phone = z
  .string()
  .trim()
  .max(32)
  .regex(/^[0-9+()\s-]*$/)
  .nullable()
  .optional();

const CreateBody = z.object({
  login: z.string().trim().toLowerCase().regex(LOGIN_PATTERN),
  fullName,
  phone,
  role,
  staffAdmin: z.boolean().optional().default(false),
  locale: z.enum(LOCALES).optional().default('ru'),
  confirmPassword: confirm,
});
const UpdateBody = z.object({
  fullName: fullName.optional(),
  phone,
  role: role.optional(),
  staffAdmin: z.boolean().optional(),
  confirmPassword: confirm,
});
const BlockBody = z.object({
  blocked: z.boolean(),
  reason: z.string().trim().max(300).optional(),
  confirmPassword: confirm,
});
const ConfirmBody = z.object({ confirmPassword: confirm });

/** Раздел «Сотрудники» (экран 8 «Управление»). Права проверяются на каждом адресе. */
@Controller('staff')
@RequirePermission('staff.manage')
export class StaffController {
  constructor(private readonly staff: StaffService) {}

  @Get()
  async list(@Res({ passthrough: true }) res: Response): Promise<StaffMember[]> {
    res.setHeader('Cache-Control', 'no-store');
    return this.staff.list();
  }

  /** Ответ содержит временный пароль — он показывается один раз и нигде не хранится в открытом виде. */
  @Post()
  async create(
    @CurrentAuth() ctx: AuthContext,
    @Body() body: unknown,
    @ClientIp() ip: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { confirmPassword, ...input } = parseBody(CreateBody, body);
    res.setHeader('Cache-Control', 'no-store');
    return this.staff.create(ctx, { ...input, phone: input.phone ?? null }, confirmPassword, ip);
  }

  @Patch(':id')
  async update(
    @CurrentAuth() ctx: AuthContext,
    @Param('id') id: string,
    @Body() body: unknown,
    @ClientIp() ip: string | null,
  ): Promise<StaffMember> {
    const { confirmPassword, ...input } = parseBody(UpdateBody, body);
    return this.staff.update(ctx, id, input, confirmPassword, ip);
  }

  @Post(':id/status')
  @HttpCode(200)
  async setStatus(
    @CurrentAuth() ctx: AuthContext,
    @Param('id') id: string,
    @Body() body: unknown,
    @ClientIp() ip: string | null,
  ): Promise<StaffMember> {
    const { blocked, reason, confirmPassword } = parseBody(BlockBody, body);
    return this.staff.setBlocked(ctx, id, blocked, reason ?? null, confirmPassword, ip);
  }

  @Post(':id/reset-password')
  @HttpCode(200)
  async resetPassword(
    @CurrentAuth() ctx: AuthContext,
    @Param('id') id: string,
    @Body() body: unknown,
    @ClientIp() ip: string | null,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { confirmPassword } = parseBody(ConfirmBody, body);
    res.setHeader('Cache-Control', 'no-store');
    return this.staff.resetPassword(ctx, id, confirmPassword, ip);
  }
}
