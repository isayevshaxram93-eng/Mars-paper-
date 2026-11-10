import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { ClientIp, CurrentAuth, RequirePermission, type AuthContext } from '../auth/auth.decorators';
import { parseBody } from '../common/errors';
import type { DocLang } from '../documents/templates';
import { InvoicesService } from './invoices.service';

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i);
const CreateBody = z.object({
  orderIds: z.array(uuid).min(1).max(50),
  idempotencyKey: z.string().min(8).max(64).nullish().transform((v) => v ?? null),
});
const ReasonBody = z.object({ reason: z.string().trim().min(3).max(300) });
const ListQuery = z.object({ clientId: uuid.optional(), orderId: uuid.optional() });
const PdfQuery = z.object({ lang: z.enum(['ru', 'uz-Latn']).optional(), version: z.coerce.number().int().min(1).optional() });

/** Счета на оплату (У9-2…У9-4, У9-24). */
@Controller('invoices')
export class InvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @Get()
  list(@CurrentAuth() ctx: AuthContext, @Query() q: unknown) {
    return this.invoices.list(ctx, parseBody(ListQuery, q));
  }

  @Get(':id')
  async get(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Query() q: unknown) {
    const { requisites: _r, ...view } = await this.invoices.get(ctx, id, parseBody(PdfQuery, q).version);
    return view;
  }

  @Get(':id/pdf')
  async pdf(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Query() q: unknown, @Res() res: Response) {
    const b = parseBody(PdfQuery, q);
    const lang: DocLang = b.lang ?? ctx.user.locale;
    const f = await this.invoices.pdf(ctx, id, lang, b.version);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${f.name}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(f.file);
  }

  /** Выставляют менеджер (свои заказы), ГМ и владелец; кассир и бухгалтер — только смотрят и печатают. */
  @Post()
  @RequirePermission('orders.all', 'orders.own')
  create(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    return this.invoices.create(ctx, parseBody(CreateBody, body), ip);
  }

  @Post(':id/cancel')
  @RequirePermission('orders.all', 'orders.own')
  @HttpCode(204)
  async cancel(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.invoices.cancel(ctx, id, parseBody(ReasonBody, body).reason, ip);
  }
}
