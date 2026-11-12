import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { MAX_CREDIT_DAYS, MAX_PAYMENT, PAYMENT_METHODS } from '@mars/shared';
import { z } from 'zod';
import { ClientIp, CurrentAuth, RequirePermission, type AuthContext } from '../auth/auth.decorators';
import { parseBody } from '../common/errors';
import { FinanceService } from './finance.service';

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i);
const amount = z.number().int().min(1).max(MAX_PAYMENT);
const reason = z.string().trim().min(3).max(300);
const key = z.string().min(8).max(64);

const PaymentBody = z.object({
  clientId: uuid,
  amount,
  method: z.enum(PAYMENT_METHODS),
  note: z.string().trim().max(300).nullish().transform((v) => v || null),
  idempotencyKey: key,
});
const RefundBody = z.object({ clientId: uuid, amount, method: z.enum(PAYMENT_METHODS), reason, idempotencyKey: key });
/** Причина отказа обязательна (docs/22, п. 6); при одобрении комментарий по желанию. */
const DecideBody = z
  .object({ approve: z.boolean(), note: z.string().trim().max(300).nullish().transform((v) => v || null) })
  .refine((b) => b.approve || (b.note ?? '').length >= 3, { path: ['note'], message: 'Укажите причину отказа' });
/** Способ берётся из запроса на возврат; поле нужно только для старых запросов без способа. */
const PayBody = z.object({ method: z.enum(PAYMENT_METHODS).nullish().transform((v) => v ?? null) });
const CancelBody = z.object({ reason });
const CreditBody = z.object({ limit: z.number().int().min(0).max(MAX_PAYMENT * 10), days: z.number().int().min(0).max(MAX_CREDIT_DAYS) });
const DayQuery = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });
const SearchQuery = z.object({ q: z.string().max(60).default('') });
const RefundQuery = z.object({ status: z.enum(['open', 'done']).default('open') });

/**
 * Экран 6 «Оплаты» (ТЗ 1.1, разделы 3.5, 6, 8; решения Ф8-1…Ф8-10). Права проверяются здесь и
 * в сервисе: наличные — кассир, перечисление — бухгалтер, карта — оба, отмена — бухгалтер и владелец.
 * Возврат аванса: запрос — менеджер или бухгалтер, решение и исправление — ГМ или владелец, выплата — касса.
 */
@Controller('finance')
export class FinanceController {
  constructor(private readonly finance: FinanceService) {}

  @Get('clients')
  search(@CurrentAuth() ctx: AuthContext, @Query() q: unknown) {
    return this.finance.searchClients(ctx, parseBody(SearchQuery, q).q);
  }

  @Get('clients/:id')
  client(@CurrentAuth() ctx: AuthContext, @Param('id') id: string) {
    return this.finance.clientFinance(ctx, id);
  }

  @Put('clients/:id/credit')
  @RequirePermission('credit.manage')
  @HttpCode(204)
  async credit(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(CreditBody, body);
    await this.finance.setCredit(ctx, id, b.limit, b.days, ip);
  }

  @Post('payments')
  @RequirePermission('payments.cash', 'payments.bank', 'payments.card')
  @HttpCode(201)
  receive(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    return this.finance.receive(ctx, parseBody(PaymentBody, body), ip);
  }

  @Get('payments')
  day(@CurrentAuth() ctx: AuthContext, @Query() q: unknown) {
    const d = parseBody(DayQuery, q).day ?? new Date().toISOString().slice(0, 10);
    return this.finance.day(ctx, d);
  }

  /** Что сделает отмена: все затронутые заказы и суммы — до подтверждения (У9-9). */
  @Get('payments/:id/cancel-preview')
  @RequirePermission('payments.cancel')
  cancelPreview(@CurrentAuth() ctx: AuthContext, @Param('id') id: string) {
    return this.finance.cancelPreview(ctx, id);
  }

  @Post('payments/:id/cancel')
  @RequirePermission('payments.cancel')
  @HttpCode(204)
  async cancel(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.finance.cancelPayment(ctx, id, parseBody(CancelBody, body).reason, ip);
  }

  @Get('refunds')
  refunds(@CurrentAuth() ctx: AuthContext, @Query() q: unknown) {
    return this.finance.refunds(ctx, parseBody(RefundQuery, q).status);
  }

  @Post('refunds')
  @RequirePermission('refunds.request')
  @HttpCode(201)
  requestRefund(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    return this.finance.requestRefund(ctx, parseBody(RefundBody, body), ip);
  }

  @Post('refunds/:id/decide')
  @RequirePermission('refunds.approve')
  @HttpCode(204)
  async decideRefund(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(DecideBody, body);
    await this.finance.decideRefund(ctx, id, b.approve, b.note, ip);
  }

  @Post('refunds/:id/pay')
  @RequirePermission('refunds.payout')
  @HttpCode(204)
  async payRefund(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.finance.payRefund(ctx, id, parseBody(PayBody, body ?? {}).method, ip);
  }

  /** Отмена своего запроса главным менеджером до решения владельца (docs/23, п. 4); права проверяет сервис. */
  @Post('refunds/:id/cancel')
  @RequirePermission('refunds.request')
  @HttpCode(204)
  async cancelRefund(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.finance.cancelRefund(ctx, id, parseBody(CancelBody, body).reason, ip);
  }

  /** Исправление ошибочного возврата обратной операцией (замечание приёмки №1, п. 14). */
  @Post('refunds/:id/reverse')
  @RequirePermission('refunds.approve')
  @HttpCode(204)
  async reverseRefund(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.finance.reverseRefund(ctx, id, parseBody(CancelBody, body).reason, ip);
  }

  @Get('attention')
  attention(@CurrentAuth() ctx: AuthContext) {
    return this.finance.attention(ctx);
  }
}
