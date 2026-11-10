import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { RETURN_KINDS } from '@mars/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { ClientIp, CurrentAuth, RequirePermission, type AuthContext } from '../auth/auth.decorators';
import { parseBody } from '../common/errors';
import type { DocLang } from '../documents/templates';
import { WaybillsService } from './waybills.service';

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i);
const note = z.string().trim().max(300).nullish().transform((v) => v || null);
const reason = z.string().trim().min(3).max(300);
const Driver = z.object({
  driverId: uuid.nullish().transform((v) => v ?? null),
  name: z.string().trim().min(2).max(200),
  phone: z.string().trim().min(9).max(30),
  plate: z.string().trim().min(2).max(20),
});
const CreateBody = z.object({
  lineIds: z.array(uuid).min(1).max(100),
  driver: Driver,
  note,
  idempotencyKey: z.string().min(8).max(64).nullish().transform((v) => v ?? null),
});
// «Выдано» только вместе с отметкой «Подписанный экземпляр получен» (У9-6).
const IssueBody = z.object({ signedCopy: z.literal(true) });
const BackBody = z.object({ kind: z.enum(RETURN_KINDS), note });
const CorrectBody = z.object({ name: z.string().trim().min(2).max(200), phone: z.string().trim().min(9).max(30), plate: z.string().trim().min(2).max(20), note, reason });
const DecideBody = z.object({ approve: z.boolean(), note });
const ListQuery = z.object({ status: z.enum(['open', 'issued', 'all']).default('open'), clientId: uuid.optional(), orderId: uuid.optional() });
const LangQuery = z.object({ lang: z.enum(['ru', 'uz-Latn']).optional(), html: z.enum(['1']).optional() });

const sendPdf = (res: Response, f: { file: Buffer; name: string }) => {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${f.name}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(f.file);
};

/** Накладные (У9-5…У9-7, У9-18…У9-21, У9-25). */
@Controller('waybills')
export class WaybillsController {
  constructor(private readonly waybills: WaybillsService) {}

  @Get()
  list(@CurrentAuth() ctx: AuthContext, @Query() q: unknown) {
    return this.waybills.list(ctx, parseBody(ListQuery, q));
  }

  @Get('attention')
  attention(@CurrentAuth() ctx: AuthContext) {
    return this.waybills.attention(ctx);
  }

  @Get(':id')
  get(@CurrentAuth() ctx: AuthContext, @Param('id') id: string) {
    return this.waybills.get(ctx, id);
  }

  @Get(':id/pdf')
  async pdf(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Query() q: unknown, @Res() res: Response) {
    const b = parseBody(LangQuery, q);
    const lang: DocLang = b.lang ?? ctx.user.locale;
    const f = await this.waybills.pdf(ctx, id, lang, b.html === '1');
    // ?html=1 — та же форма для просмотра на экране без скачивания файла.
    if (f.html !== undefined) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(f.html);
      return;
    }
    sendPdf(res, f);
  }

  @Get(':id/corrections/:cid/pdf')
  async correctionPdf(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Param('cid') cid: string, @Query() q: unknown, @Res() res: Response) {
    const lang: DocLang = parseBody(LangQuery, q).lang ?? ctx.user.locale;
    sendPdf(res, await this.waybills.correctionPdf(ctx, id, cid, lang));
  }

  /** Оформляет менеджер (свои заказы), ГМ и владелец (любые) — У9-5, У9-21. */
  @Post()
  @RequirePermission('orders.all', 'orders.own')
  create(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    return this.waybills.create(ctx, parseBody(CreateBody, body), ip);
  }

  @Post(':id/issue')
  @RequirePermission('issue.goods')
  @HttpCode(204)
  async issue(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    parseBody(IssueBody, body);
    await this.waybills.issue(ctx, id, ip);
  }

  @Post(':id/return')
  @RequirePermission('issue.goods')
  @HttpCode(204)
  async giveBack(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(BackBody, body);
    await this.waybills.giveBack(ctx, id, b.kind, b.note, ip);
  }

  @Post(':id/cancel')
  @RequirePermission('orders.all', 'orders.own')
  @HttpCode(204)
  async cancel(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.waybills.cancel(ctx, id, parseBody(z.object({ reason }), body).reason, ip);
  }

  @Post(':id/corrections')
  @RequirePermission('orders.all', 'orders.own')
  correct(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    return this.waybills.requestCorrection(ctx, id, parseBody(CorrectBody, body), ip);
  }

  @Post('corrections/:cid/decide')
  @RequirePermission('approvals.decide')
  @HttpCode(204)
  async decide(@CurrentAuth() ctx: AuthContext, @Param('cid') cid: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(DecideBody, body);
    await this.waybills.decideCorrection(ctx, cid, b.approve, b.note, ip);
  }
}
