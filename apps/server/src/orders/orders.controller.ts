import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { LINE_KINDS, MAX_LINES, MAX_SHEETS, MAX_UNITS_PER_LINE, ORDER_RESERVE_DAYS, PRICE_MAX, SIZE_PATTERN, UNIT_WEIGHT_MAX_TENTHS, parseKg } from '@mars/shared';
import { z } from 'zod';
import { ClientIp, CurrentAuth, RequirePermission, type AuthContext } from '../auth/auth.decorators';
import { parseBody } from '../common/errors';
import { OrdersService, type LineInput } from './orders.service';

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i);
const size = z
  .string()
  .trim()
  .transform((v) => v.replace(',', '.'))
  .refine((v) => SIZE_PATTERN.test(v) && Number(v) >= 1 && Number(v) <= 1000, 'size');
const reason = z.string().trim().min(3).max(300);
const note = z.string().trim().max(300).nullish().transform((v) => v || null);
const days = z.number().int().refine((d) => (ORDER_RESERVE_DAYS as readonly number[]).includes(d), 'days');

const Line = z
  .object({
    id: uuid.nullish().transform((v) => v ?? null),
    kind: z.enum(LINE_KINDS),
    productId: uuid,
    formatId: uuid,
    unitIds: z.array(uuid).min(1).max(MAX_UNITS_PER_LINE).nullish().transform((v) => v ?? null),
    count: z.number().int().min(1).max(MAX_UNITS_PER_LINE).nullish().transform((v) => v ?? null),
    sheetWidthCm: size.nullish().transform((v) => v ?? null),
    sheetLengthCm: size.nullish().transform((v) => v ?? null),
    sheets: z.number().int().min(1).max(MAX_SHEETS).nullish().transform((v) => v ?? null),
    batchIds: z.array(uuid).min(1).max(50).nullish().transform((v) => v ?? null),
    discount: z.number().int().min(0).max(PRICE_MAX).default(0),
  })
  .refine((l) => l.kind === 'sheets' || Boolean(l.unitIds) !== Boolean(l.count), { path: ['count'], message: 'units_or_count' })
  .refine((l) => l.kind !== 'sheets' || (l.sheetWidthCm && l.sheetLengthCm && l.sheets), { path: ['sheets'], message: 'required' });

const CreateBody = z.object({
  clientId: uuid,
  urgent: z.boolean().default(false),
  note,
  // Не указан — срок по умолчанию из настроек (У9-17).
  reserveDays: days.nullish().transform((v) => v ?? null),
  idempotencyKey: z.string().min(8).max(64).nullish().transform((v) => v ?? null),
  lines: z.array(Line).min(1).max(MAX_LINES),
});
const UpdateBody = z.object({
  version: z.number().int().min(1),
  urgent: z.boolean().default(false),
  note,
  // Не указан — срок по умолчанию из настроек (У9-17).
  reserveDays: days.nullish().transform((v) => v ?? null),
  lines: z.array(Line).min(1).max(MAX_LINES),
});
const ListQuery = z.object({
  tab: z.enum(['active', 'ready', 'done', 'cancelled', 'all']).default('active'),
  q: z.string().max(60).optional(),
  clientId: uuid.optional(),
});
const CancelBody = z.object({ reason });
const DecideBody = z.object({ approve: z.boolean(), note });
const ChangeBody = z.object({ reason });
const ChangeDecideBody = z.object({ decision: z.enum(['return', 'cancel', 'reject']), note });
const kgField = (min: number) =>
  z.string().transform((v, c) => {
    const t = parseKg(v);
    if (t === null || t < min || t > UNIT_WEIGHT_MAX_TENTHS * 20) {
      c.addIssue({ code: 'custom', message: 'weight' });
      return z.NEVER;
    }
    return t;
  });
// 0 пригодных листов — только при отмене или «Закрыть по факту» и с причиной (docs/26, docs/27): статус проверяет сервис.
const FactBody = z.object({
  actualSheets: z.number().int().min(0).max(MAX_SHEETS),
  actualKg: kgField(0),
  reason: z.string().trim().min(3).max(500).nullish().transform((v) => v ?? null),
});
/** Каждый рулон позиции «целый рулон с резкой»: remainderKg = null — «не трогал» (docs/27). */
const RollReportBody = z.object({
  units: z
    .array(z.object({ unitId: z.string().uuid(), remainderKg: z.union([kgField(0), z.null()]) }))
    .min(1)
    .max(50),
  /** Почему бумага израсходована, а пригодных листов нет (брак, отходы) — обязательна в этом случае. */
  reason: z.string().trim().min(3).max(500).nullish().transform((v) => v ?? null),
});
const ReasonOnly = z.object({ reason });
const BatchWeightBody = z.object({ weightKg: kgField(1) });
const AgreeBody = z.object({ accept: z.enum(['actual', 'ordered', 'recut']), note: reason });
const CreditDecideBody = z.object({ approve: z.boolean(), days: z.number().int().min(0).max(365).nullish().transform((v) => v ?? null), note });
const BatchQuery = z.object({ productId: uuid.optional(), w: z.string().regex(/^\d{1,4}(\.\d)?$/).optional(), l: z.string().regex(/^\d{1,4}(\.\d)?$/).optional() });
const ExtendBody = z.object({ days });
const SwapBody = z.object({ fromUnitId: uuid, toUnitId: uuid });

const lines = (ls: z.infer<typeof Line>[]): LineInput[] => ls;

/**
 * Заказы. Права — раздел 8 ТЗ 1.1: заказ — владелец и главный менеджер (все), менеджер (свои);
 * согласования — главный менеджер; вес и количество листов вводит резчик (Л-5), отклонения
 * подтверждают главный менеджер и менеджер (свои);
 * выдача — заведующий складом.
 */
@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get()
  @RequirePermission('orders.all', 'orders.own')
  list(@CurrentAuth() ctx: AuthContext, @Query() query: unknown) {
    const q = parseBody(ListQuery, query);
    return this.orders.list(ctx, { tab: q.tab, search: q.q?.trim() || null, clientId: q.clientId ?? null });
  }

  @Get('attention')
  @RequirePermission('orders.all', 'orders.own')
  attention(@CurrentAuth() ctx: AuthContext) {
    return this.orders.attention(ctx);
  }

  @Get('issue')
  @RequirePermission('issue.goods')
  toIssue(@CurrentAuth() ctx: AuthContext) {
    return this.orders.toIssue(ctx);
  }

  @Get(':id')
  @RequirePermission('orders.all', 'orders.own')
  get(@CurrentAuth() ctx: AuthContext, @Param('id') id: string) {
    return this.orders.get(ctx, id);
  }

  @Post()
  @RequirePermission('orders.all', 'orders.own')
  async create(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(CreateBody, body);
    return { id: await this.orders.create(ctx, { ...b, lines: lines(b.lines) }, ip) };
  }

  @Put(':id')
  @RequirePermission('orders.all', 'orders.own')
  @HttpCode(204)
  async update(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(UpdateBody, body);
    await this.orders.update(ctx, id, { ...b, lines: lines(b.lines) }, ip);
  }

  @Post(':id/cancel')
  @RequirePermission('orders.all', 'orders.own')
  @HttpCode(204)
  async cancel(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.orders.cancel(ctx, id, parseBody(CancelBody, body).reason, ip);
  }

  /** Завершить «Закрыть по факту» после ответа резчика (docs/27): ГМ и владелец. */
  @Post(':id/close/finish')
  @RequirePermission('orders.all')
  @HttpCode(204)
  async finishClose(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @ClientIp() ip: string | null) {
    await this.orders.finishClose(ctx, id, ip);
  }

  /** Завершить отмену после начала резки (docs/26): ГМ и владелец, когда резчик всё сдал. */
  @Post(':id/cancel/finish')
  @RequirePermission('orders.all')
  @HttpCode(204)
  async finishCancel(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @ClientIp() ip: string | null) {
    await this.orders.finishCancel(ctx, id, ip);
  }

  @Post(':id/workshop')
  @RequirePermission('orders.all', 'orders.own')
  @HttpCode(204)
  async toWorkshop(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @ClientIp() ip: string | null) {
    await this.orders.toWorkshop(ctx, id, ip);
  }

  @Post(':id/workshop/return')
  @RequirePermission('approvals.decide')
  @HttpCode(204)
  async fromWorkshop(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @ClientIp() ip: string | null) {
    await this.orders.fromWorkshop(ctx, id, ip);
  }

  @Post(':id/lines/:lineId/fact')
  @RequirePermission('cutting.work')
  @HttpCode(200)
  async fact(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Param('lineId') lineId: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(FactBody, body);
    return this.orders.reportFact(ctx, id, lineId, { actualTenths: b.actualKg, actualSheets: b.actualSheets, reason: b.reason }, ip);
  }

  /** Резчик подтверждает каждый рулон клиента при отмене или «Закрыть по факту» (docs/27). */
  @Post(':id/lines/:lineId/roll-report')
  @RequirePermission('cutting.work')
  @HttpCode(200)
  async rollReport(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Param('lineId') lineId: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(RollReportBody, body);
    return this.orders.reportRolls(ctx, id, lineId, b.units.map((u) => ({ unitId: u.unitId, remainderTenths: u.remainderKg })), b.reason, ip);
  }

  @Post(':id/credit')
  @RequirePermission('orders.all', 'orders.own')
  @HttpCode(200)
  requestCredit(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @ClientIp() ip: string | null) {
    return this.orders.requestCredit(ctx, id, ip);
  }

  @Post(':id/credit/decide')
  @RequirePermission('approvals.decide')
  @HttpCode(204)
  async decideCredit(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(CreditDecideBody, body);
    await this.orders.decideCredit(ctx, id, b.approve, b.days, b.note, ip);
  }

  @Post(':id/lines/:lineId/confirm-weight')
  @RequirePermission('sheets_weight.all', 'sheets_weight.own')
  @HttpCode(204)
  async confirmWeight(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Param('lineId') lineId: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.orders.confirmWeight(ctx, id, lineId, parseBody(ReasonOnly, body).reason, ip);
  }

  @Post(':id/lines/:lineId/agree-count')
  @RequirePermission('sheets_weight.all', 'sheets_weight.own')
  @HttpCode(204)
  async agreeCount(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Param('lineId') lineId: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(AgreeBody, body);
    await this.orders.agreeCount(ctx, id, lineId, b.accept, b.note, ip);
  }

  @Post(':id/approval')
  @RequirePermission('approvals.decide')
  @HttpCode(204)
  async decide(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(DecideBody, body);
    await this.orders.decidePrice(ctx, id, b.approve, b.note, ip);
  }

  @Post(':id/change-request')
  @RequirePermission('approvals.request')
  @HttpCode(204)
  async requestChange(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.orders.requestChange(ctx, id, parseBody(ChangeBody, body).reason, ip);
  }

  @Post(':id/change-request/decide')
  @RequirePermission('approvals.decide')
  @HttpCode(204)
  async decideChange(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(ChangeDecideBody, body);
    await this.orders.decideChange(ctx, id, b.decision, b.note, ip);
  }

  @Post(':id/extend')
  @RequirePermission('approvals.decide')
  @HttpCode(204)
  async extend(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.orders.extend(ctx, id, parseBody(ExtendBody, body).days, ip);
  }

  @Post(':id/lines/:lineId/swap')
  @RequirePermission('issue.goods')
  @HttpCode(204)
  async swap(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Param('lineId') lineId: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(SwapBody, body);
    await this.orders.swapUnit(ctx, id, lineId, b.fromUnitId, b.toUnitId, ip);
  }

  // Выдача — только по накладной (У9-5): POST /api/waybills/:id/issue.

  /** «Закрыть по факту» (У9-22, У9-26): менеджер — сам или запросом ГМ; ГМ и владелец — сразу. */
  @Post(':id/close')
  @RequirePermission('orders.all', 'orders.own')
  async close(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    return this.orders.closeByFact(ctx, id, parseBody(ReasonOnly, body).reason, ip);
  }

  /** ГМ отмечает проверку заказа прежнего правила +0,75 % (ВР-16). */
  @Post(':id/pricing-review')
  @RequirePermission('approvals.decide')
  @HttpCode(204)
  async reviewPricing(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.orders.reviewPricing(ctx, id, parseBody(ReasonOnly, body).reason, ip);
  }

  @Post(':id/close/decide')
  @RequirePermission('approvals.decide')
  @HttpCode(204)
  async decideClose(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(DecideBody, body);
    await this.orders.decideClose(ctx, id, b.approve, b.note, ip);
  }
}

/** Партии готовых листов (Л-7) — в «Наличии» для всех, кто видит склад. */
@Controller('sheet-batches')
export class SheetBatchesController {
  constructor(private readonly orders: OrdersService) {}

  @Get()
  @RequirePermission('stock.view')
  async list(@CurrentAuth() ctx: AuthContext, @Query() q: unknown) {
    const f = parseBody(BatchQuery, q);
    return this.orders.sheetBatches(ctx, { productId: f.productId, widthCm: f.w, lengthCm: f.l });
  }

  /** Фактический вес партии — только контроль (ВР-12). */
  @Post(':id/weight')
  @RequirePermission('cutting.work', 'sheets_weight.all', 'sheets_weight.own')
  @HttpCode(204)
  async weigh(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.orders.weighBatch(ctx, id, parseBody(BatchWeightBody, body).weightKg, ip);
  }
}
