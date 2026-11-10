import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { ClientIp, CurrentAuth, RequirePermission, type AuthContext } from '../auth/auth.decorators';
import { parseBody } from '../common/errors';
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
