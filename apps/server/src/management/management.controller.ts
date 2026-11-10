import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import type { ReportFilters } from '@mars/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { ClientIp, CurrentAuth, RequirePermission, type AuthContext } from '../auth/auth.decorators';
import { Errors, parseBody } from '../common/errors';
import { PdfService } from '../documents/pdf.service';
import { reportHtml } from '../documents/templates';
import { SettingsService } from '../settings/settings.service';
import { RemindersService } from './reminders.service';
import { reportXlsx } from './report-export';
import { ReportsService, todayTashkent } from './reports.service';
import { DelegationService } from './delegation.service';

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i);
const AssignBody = z.object({
  userId: uuid,
  startsAt: z.coerce.date(),
  endsAt: z.coerce.date(),
  note: z.string().trim().max(300).nullish().transform((v) => v || null),
});
const RevokeBody = z.object({ reason: z.string().trim().min(3).max(300) });

/** Временный заместитель заведующего складом (№22, У9-23) — только владелец. */
@Controller('delegations')
export class DelegationsController {
  constructor(private readonly delegations: DelegationService) {}

  @Get()
  @RequirePermission('delegation.assign')
  list() {
    return this.delegations.list();
  }

  @Get('candidates')
  @RequirePermission('delegation.assign')
  candidates() {
    return this.delegations.candidates();
  }

  @Post()
  @RequirePermission('delegation.assign')
  assign(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    return this.delegations.assign(ctx, parseBody(AssignBody, body), ip);
  }

  @Post(':id/revoke')
  @RequirePermission('delegation.assign')
  @HttpCode(204)
  async revoke(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.delegations.revoke(ctx, id, parseBody(RevokeBody, body).reason, ip);
  }
}

const KindParam = z.enum(['sales', 'payments', 'debts', 'discounts', 'shipments', 'stock', 'overdue']);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const ReportQuery = z.object({
  from: day.optional(),
  to: day.optional(),
  managerId: uuid.optional(),
  clientId: uuid.optional(),
  category: z.string().max(40).optional(),
  method: z.enum(['cash', 'bank', 'card']).optional(),
  bucket: z.enum(['d30', 'd60', 'd60plus']).optional(),
  overdueOnly: z.enum(['1']).optional(),
  format: z.enum(['json', 'xlsx', 'pdf']).default('json'),
});

/** Отчёты (У9-10…У9-13): экран, Excel и PDF — из одних и тех же данных; права — на сервере. */
@Controller('reports')
export class ReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly printer: PdfService,
    private readonly settings: SettingsService,
  ) {}

  @Get('debtors')
  debtors(@CurrentAuth() ctx: AuthContext, @Query() q: unknown) {
    const b = parseBody(z.object({ managerId: uuid.optional(), overdueOnly: z.enum(['1']).optional() }), q);
    return this.reports.debtors(ctx, { managerId: b.managerId, overdueOnly: b.overdueOnly === '1' });
  }

  @Get(':kind')
  async report(@CurrentAuth() ctx: AuthContext, @Param('kind') kind: string, @Query() q: unknown, @Res() res: Response, @ClientIp() ip: string | null) {
    const k = parseBody(KindParam, kind);
    const b = parseBody(ReportQuery, q);
    const today = todayTashkent();
    const f: ReportFilters = {
      from: b.from ?? today.slice(0, 8) + '01',
      to: b.to ?? today,
      ...(b.managerId ? { managerId: b.managerId } : {}),
      ...(b.clientId ? { clientId: b.clientId } : {}),
      ...(b.category ? { category: b.category } : {}),
      ...(b.method ? { method: b.method } : {}),
      ...(b.bucket ? { bucket: b.bucket } : {}),
      ...(b.overdueOnly ? { overdueOnly: true } : {}),
    };
    if (f.from > f.to) throw Errors.badRequest('Начало периода позже конца');
    const view = await this.reports.build(ctx, k, f, ctx.user.locale);
    res.setHeader('Cache-Control', 'no-store');
    if (b.format === 'json') {
      res.json(view);
      return;
    }
    await this.reports.logExport(ctx, k, b.format, f, ip);
    const name = `${k}_${f.from}_${f.to}`;
    if (b.format === 'xlsx') {
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${name}.xlsx"`);
      res.send(reportXlsx(view));
      return;
    }
    const html = reportHtml(view, { logo: this.printer.logo(), fontCss: this.printer.fontCss(), lang: ctx.user.locale, requisites: await this.settings.company() });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${name}.pdf"`);
    res.send(await this.printer.render(html));
  }
}

const DraftQuery = z.object({ clientId: uuid });
const OpenBody = z.object({
  clientId: uuid,
  contactId: uuid.nullable(),
  locale: z.enum(['ru', 'uz']),
  text: z.string().trim().min(5).max(1500),
});

/** Напоминание в WhatsApp (У9-14…У9-16): ГМ и владелец — любым клиентам, менеджер — своим закреплённым. */
@Controller('reminders')
export class RemindersController {
  constructor(private readonly reminders: RemindersService) {}

  @Get('draft')
  @RequirePermission('reminders.any', 'reminders.own')
  draft(@CurrentAuth() ctx: AuthContext, @Query() q: unknown) {
    return this.reminders.draft(ctx, parseBody(DraftQuery, q).clientId);
  }

  @Post()
  @RequirePermission('reminders.any', 'reminders.own')
  open(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    return this.reminders.open(ctx, parseBody(OpenBody, body), ip);
  }

  @Get()
  history(@CurrentAuth() ctx: AuthContext, @Query() q: unknown) {
    return this.reminders.history(ctx, parseBody(DraftQuery, q).clientId);
  }
}
