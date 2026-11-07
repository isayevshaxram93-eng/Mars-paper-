import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { CATEGORIES, COST_PATTERN, UNIT_WEIGHT_MAX_TENTHS, parseKg, CORRECTION_KINDS } from '@mars/shared';
import { z } from 'zod';
import { ClientIp, CurrentAuth, RequirePermission, type AuthContext } from '../auth/auth.decorators';
import { parseBody } from '../common/errors';
import { StockService } from './stock.service';

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i);
/** Вес «755,5» → десятые доли кг; больше нуля и не больше 5 000 кг. */
const weight = z
  .string()
  .transform((v, c) => {
    const t = parseKg(v);
    if (t === null || t <= 0 || t > UNIT_WEIGHT_MAX_TENTHS) {
      c.addIssue({ code: 'custom', message: 'weight' });
      return z.NEVER;
    }
    return t;
  });
/** Вес, который может быть нулём (остаток после резки, корректировка). */
const weightOrZero = z.string().transform((v, c) => {
  const t = parseKg(v);
  if (t === null || t > UNIT_WEIGHT_MAX_TENTHS) {
    c.addIssue({ code: 'custom', message: 'weight' });
    return z.NEVER;
  }
  return t;
});

const ReceiptBody = z.object({
  note: z.string().trim().max(300).nullish().transform((v) => v || null),
  idempotencyKey: z.string().min(8).max(64).nullish().transform((v) => v ?? null),
  groups: z
    .array(
      z.object({
        productId: uuid,
        formatId: uuid,
        costPerKgUsd: z
          .string()
          .trim()
          .nullish()
          .transform((v) => (v ? v.replace(',', '.') : null))
          .refine((v) => v === null || (COST_PATTERN.test(v) && Number(v) > 0), 'cost'),
        units: z
          .array(
            z.object({
              weightKg: weight,
              factoryNumber: z
                .string()
                .trim()
                .max(40)
                .nullish()
                .transform((v) => v?.toUpperCase() || null),
            }),
          )
          .min(1)
          .max(500),
      }),
    )
    .min(1)
    .max(50),
});
const ConfirmBody = z.object({
  lines: z.array(z.object({ unitId: uuid, actualKg: weight.nullable() })).min(1).max(5000),
});
const StatusQuery = z.object({ status: z.enum(['awaiting', 'done']).default('awaiting') });
const StockQuery = z.object({ category: z.enum(CATEGORIES).optional() });
const RemainderBody = z.object({ remainderKg: weightOrZero });
const TakeBody = z.object({ lineIds: z.array(uuid).max(20).default([]) });
const CorrectionBody = z.object({ unitId: uuid, newKg: weightOrZero, reason: z.string().trim().min(3).max(300), kind: z.enum(CORRECTION_KINDS).default('stock') });
const DecideBody = z.object({ confirm: z.boolean(), note: z.string().trim().max(300).nullish().transform((v) => v || null) });
const ExtendBody = z.object({ expiresAt: z.coerce.date().refine((d) => d.getTime() > Date.now(), 'future') });
const CancelBody = z.object({ reason: z.string().trim().min(2).max(300) });
const FindQuery = z.object({ q: z.string().max(40) });

/**
 * Склад-минимум. Права — по разделу 8 ТЗ 1.1:
 * поступление — вводят владелец и главный менеджер, подтверждает заведующий складом;
 * наличие — все, кроме резчика; резчик — свой экран; выдача — заведующий складом;
 * корректировка — вводит склад, подтверждает главный менеджер.
 */
@Controller('stock')
export class StockController {
  constructor(private readonly stock: StockService) {}

  // ---------- Наличие ----------

  @Get()
  @RequirePermission('stock.view')
  list(@Query() query: unknown) {
    return this.stock.stock(parseBody(StockQuery, query).category ?? null);
  }

  @Get('units/find')
  @RequirePermission('stock.view')
  find(@CurrentAuth() ctx: AuthContext, @Query() query: unknown) {
    return this.stock.findUnit(ctx, parseBody(FindQuery, query).q);
  }

  @Get('units/:id')
  @RequirePermission('stock.view')
  unit(@CurrentAuth() ctx: AuthContext, @Param('id') id: string) {
    return this.stock.unit(ctx, id);
  }

  // ---------- Поступление ----------

  @Get('receipts')
  @RequirePermission('receiving.enter', 'receiving.confirm')
  receipts(@CurrentAuth() ctx: AuthContext, @Query() query: unknown) {
    return this.stock.receipts(ctx, parseBody(StatusQuery, query).status);
  }

  @Get('receipts/:id')
  @RequirePermission('receiving.enter', 'receiving.confirm')
  receipt(@CurrentAuth() ctx: AuthContext, @Param('id') id: string) {
    return this.stock.receipt(ctx, id);
  }

  @Post('receipts')
  @RequirePermission('receiving.enter')
  async create(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(ReceiptBody, body);
    const id = await this.stock.createReceipt(
      ctx,
      {
        note: b.note,
        idempotencyKey: b.idempotencyKey,
        groups: b.groups.map((g) => ({
          productId: g.productId,
          formatId: g.formatId,
          costPerKgUsd: g.costPerKgUsd,
          units: g.units.map((u) => ({ weightTenths: u.weightKg, factoryNumber: u.factoryNumber })),
        })),
      },
      ip,
    );
    return { id };
  }

  @Post('receipts/:id/cancel')
  @RequirePermission('receiving.enter')
  @HttpCode(204)
  async cancel(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @ClientIp() ip: string | null) {
    await this.stock.cancelReceipt(ctx, id, ip);
  }

  @Post('receipts/:id/confirm')
  @RequirePermission('receiving.confirm')
  @HttpCode(204)
  async confirm(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(ConfirmBody, body);
    await this.stock.confirmReceipt(ctx, id, b.lines.map((l) => ({ unitId: l.unitId, actualTenths: l.actualKg })), ip);
  }

  // ---------- Резчик ----------

  @Get('cutter')
  @RequirePermission('cutting.work')
  cutter(@CurrentAuth() ctx: AuthContext) {
    return this.stock.cutterView(ctx);
  }

  @Post('cutter/:id/take')
  @RequirePermission('cutting.work')
  @HttpCode(204)
  async take(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.stock.takeRoll(ctx, id, parseBody(TakeBody, body ?? {}).lineIds, ip);
  }

  @Post('cutter/:id/remainder')
  @RequirePermission('cutting.work')
  @HttpCode(200)
  remainder(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    return this.stock.returnRemainder(ctx, id, parseBody(RemainderBody, body).remainderKg, ip);
  }

  // ---------- Резервы и выдача ----------

  @Get('reservations')
  @RequirePermission('issue.goods', 'approvals.decide')
  reservations(@CurrentAuth() ctx: AuthContext) {
    return this.stock.reservations(ctx);
  }

  @Post('reservations/:id/issue')
  @RequirePermission('issue.goods')
  @HttpCode(204)
  async issue(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @ClientIp() ip: string | null) {
    await this.stock.issueReservation(ctx, id, ip);
  }

  @Post('reservations/:id/extend')
  @RequirePermission('approvals.decide')
  @HttpCode(204)
  async extend(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.stock.extendReservation(ctx, id, parseBody(ExtendBody, body).expiresAt, ip);
  }

  @Post('reservations/:id/cancel')
  @RequirePermission('approvals.decide')
  @HttpCode(204)
  async cancelReservation(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.stock.cancelReservation(ctx, id, parseBody(CancelBody, body).reason, ip);
  }

  // ---------- Корректировка ----------

  @Get('corrections')
  @RequirePermission('stock_adjust.enter', 'stock_adjust.confirm')
  corrections(@CurrentAuth() ctx: AuthContext, @Query() query: unknown) {
    return this.stock.corrections(ctx, parseBody(StatusQuery, query).status === 'awaiting' ? 'pending' : 'done');
  }

  @Post('corrections')
  @RequirePermission('stock_adjust.enter')
  async requestCorrection(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(CorrectionBody, body);
    return { id: await this.stock.requestCorrection(ctx, b.unitId, b.newKg, b.reason, ip, b.kind) };
  }

  @Post('corrections/:id/decide')
  @RequirePermission('stock_adjust.confirm')
  @HttpCode(204)
  async decide(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(DecideBody, body);
    await this.stock.decideCorrection(ctx, id, b.confirm, b.note, ip);
  }
}
