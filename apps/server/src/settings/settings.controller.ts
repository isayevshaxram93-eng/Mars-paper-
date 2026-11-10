import { Body, Controller, Get, HttpCode, Put } from '@nestjs/common';
import { MAX_SHEET_COUNT_TOLERANCE, REMINDER_PLACEHOLDERS } from '@mars/shared';
import { z } from 'zod';
import { ClientIp, CurrentAuth, RequirePermission, type AuthContext } from '../auth/auth.decorators';
import { parseBody } from '../common/errors';
import { SettingsService } from './settings.service';

const field = (max: number) => z.string().trim().max(max).default('');
const Requisites = z.object({
  name: field(200),
  address: field(300),
  inn: z.string().trim().regex(/^\d{0,14}$/).default(''),
  bank: field(200),
  mfo: z.string().trim().regex(/^\d{0,9}$/).default(''),
  account: z.string().trim().regex(/^\d{0,30}$/).default(''),
  phone: field(60),
  email: z.union([z.literal(''), z.string().trim().email().max(120)]).default(''),
});
// Шаблон — обычный текст; неизвестные подстановки в фигурных скобках не допускаются.
const template = z
  .string()
  .trim()
  .min(10)
  .max(1000)
  .refine((v) => (v.match(/\{[a-z]+\}/g) ?? []).every((p) => (REMINDER_PLACEHOLDERS as readonly string[]).includes(p)), 'placeholder');
const Patch = z
  .object({
    company: Requisites.optional(),
    sheetCountTolerance: z.number().int().min(0).max(MAX_SHEET_COUNT_TOLERANCE).optional(),
    reminderTemplates: z.object({ ru: template, uz: template }).optional(),
    reserveDaysDefault: z.union([z.literal(1), z.literal(3), z.literal(7)]).optional(),
    paymentReminderDays: z.number().int().min(0).max(30).optional(),
  })
  .strict();
const ToleranceBody = z.object({ value: z.number().int().min(0).max(MAX_SHEET_COUNT_TOLERANCE) });

/** Настройки (У9-17): видят и меняют владелец и главный менеджер. */
@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  @RequirePermission('settings.manage')
  view() {
    return this.settings.view();
  }

  @Put()
  @RequirePermission('settings.manage')
  update(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    return this.settings.update(ctx, parseBody(Patch, body), ip);
  }

  /** Срок резерва по умолчанию для формы заказа — всем сотрудникам. */
  @Get('public')
  publicView() {
    return this.settings.publicView();
  }

  @Get('sheet-count-tolerance')
  async tolerance() {
    return { value: await this.settings.sheetCountTolerance() };
  }

  @Put('sheet-count-tolerance')
  @RequirePermission('settings.manage')
  @HttpCode(204)
  async setTolerance(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.settings.update(ctx, { sheetCountTolerance: parseBody(ToleranceBody, body).value }, ip);
  }
}
