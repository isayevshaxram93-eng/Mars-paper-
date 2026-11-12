import { Body, Controller, Get, HttpCode, HttpStatus, Put } from '@nestjs/common';
import { invalidRequisites, MAX_SHEET_COUNT_TOLERANCE, REMINDER_PLACEHOLDERS, type RequisiteField } from '@mars/shared';
import { z } from 'zod';
import { ClientIp, CurrentAuth, RequirePermission, type AuthContext } from '../auth/auth.decorators';
import { AppError, parseBody } from '../common/errors';
import { SettingsService } from './settings.service';

const field = (max: number) => z.string().trim().max(max).default('');
// Цифровые реквизиты: пробелы убираются; формат проверяет invalidRequisites (docs/23, п. 3).
const digits = (max: number) => z.string().max(max * 2).transform((v) => v.replace(/\s+/g, '')).default('');
const Requisites = z.object({
  name: field(200),
  address: field(300),
  inn: digits(14),
  bank: field(200),
  mfo: digits(5),
  account: digits(20),
  vatCode: digits(20),
  oked: field(10),
  director: field(120),
  accountant: field(120),
  phone: field(60),
  email: z.union([z.literal(''), z.string().trim().email().max(120)]).default(''),
});

/** Понятное сообщение о формате (docs/23, п. 3). Интерфейс показывает его по коду поля на русском или узбекском. */
const FORMAT_TEXT: Partial<Record<RequisiteField, string>> = {
  inn: 'ИНН — 9 цифр (у индивидуального предпринимателя допускается ПИНФЛ — 14 цифр)',
  mfo: 'МФО банка — 5 цифр',
  account: 'расчётный счёт — 20 цифр',
  vatCode: 'код НДС — только цифры',
  oked: 'ОКЭД — цифры, можно с точкой',
};
function assertRequisiteFormat(company: Record<string, string> | undefined): void {
  if (!company) return;
  const bad = invalidRequisites(company);
  if (!bad.length) return;
  throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', `Реквизиты не сохранены: неверный формат — ${bad.map((f) => FORMAT_TEXT[f]).join('; ')}`, {
    fields: Object.fromEntries(bad.map((f) => [`company.${f}`, 'format'])),
  });
}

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
    const patch = parseBody(Patch, body);
    assertRequisiteFormat(patch.company);
    return this.settings.update(ctx, patch, ip);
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
