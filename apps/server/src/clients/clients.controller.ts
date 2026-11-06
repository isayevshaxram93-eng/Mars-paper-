import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import {
  ACCESS_DECISIONS,
  CALL_RESULTS,
  CONTACT_ROLES,
  GRANT_SCOPES,
  isValidInn,
  isValidPhone,
} from '@mars/shared';
import { z } from 'zod';
import { ClientIp, CurrentAuth, RequirePermission, type AuthContext } from '../auth/auth.decorators';
import { Errors, parseBody } from '../common/errors';
import { canManageClients } from './client-access';
import { ClientDetailsService } from './client-details.service';
import { ClientRequestsService } from './client-requests.service';
import { ClientsService } from './clients.service';

const text = (max: number) => z.string().trim().max(max);
const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => v || null);
const phone = z.string().trim().max(40).refine(isValidPhone, 'phone');
const optPhone = z
  .string()
  .trim()
  .max(40)
  .nullish()
  .transform((v) => v || null)
  .refine((v) => v === null || isValidPhone(v), 'phone');
const uuid = z.string().regex(/^[0-9a-f-]{36}$/i);

const ClientBody = z.object({
  name: text(200).min(2),
  phone,
  inn: optText(20).refine((v) => v === null || isValidInn(v), 'inn'),
  address: optText(300),
});
const CreateBody = ClientBody.extend({ managerId: uuid.nullish(), acceptNameMatch: z.boolean().default(false) });
const UpdateBody = ClientBody.extend({ version: z.number().int().positive(), acceptNameMatch: z.boolean().default(false) });
const DupBody = z.object({
  name: z.string().max(200).optional(),
  phone: z.string().max(40).optional(),
  inn: z.string().max(20).optional(),
  excludeId: uuid.optional(),
});
const ListQuery = z.object({
  q: z.string().max(100).optional(),
  view: z.enum(['all', 'pending', 'mine_requests']).default('all'),
  managerId: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(300).default(300),
});
const ConfirmBody = z.object({ managerId: uuid });
const RejectBody = z.object({ reason: text(300).min(2) });
const TransferBody = z.object({ toManagerId: uuid, reason: optText(300) });
const BulkTransferBody = TransferBody.extend({ clientIds: z.array(uuid).min(1).max(1000) });
const BranchBody = z.object({ name: text(200).min(1), address: optText(300) });
const BranchManagerBody = z.object({ managerId: uuid.nullable() });
const ContactBody = z.object({
  fullName: text(200).min(1),
  position: optText(100),
  phone: optPhone,
  roles: z.array(z.enum(CONTACT_ROLES)).max(3).default([]),
  branchId: uuid.nullish().transform((v) => v ?? null),
});
const DriverBody = z.object({ fullName: text(200).min(1), phone: optPhone, vehiclePlate: optText(20) });
const CallBody = z
  .object({
    result: z.enum(CALL_RESULTS),
    comment: optText(500),
    nextContactDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullish()
      .transform((v) => v ?? null),
  })
  .refine((v) => v.result !== 'other' || v.comment, { path: ['comment'], message: 'required' });
const RequestBody = z.object({ comment: optText(300) });
const DecideBody = z.object({ decision: z.enum(ACCESS_DECISIONS), comment: optText(300) });
const GrantBody = z.object({
  managerId: uuid,
  scope: z.enum(GRANT_SCOPES),
  targetManagerId: uuid.nullish().transform((v) => v ?? null),
  clientId: uuid.nullish().transform((v) => v ?? null),
  canEdit: z.boolean().default(false),
});

/**
 * Раздел «Клиенты» (экран 3): менеджеры и руководство (ТЗ 1.1, разделы 6 и 8).
 * Кассир, бухгалтер, склад и резчик сюда не допускаются.
 */
@Controller('clients')
@RequirePermission('clients.all', 'clients.own')
export class ClientsController {
  constructor(
    private readonly clients: ClientsService,
    private readonly details: ClientDetailsService,
    private readonly requests: ClientRequestsService,
  ) {}

  @Get()
  list(@CurrentAuth() ctx: AuthContext, @Query() query: unknown) {
    return this.clients.list(ctx, parseBody(ListQuery, query) as Parameters<ClientsService['list']>[1]);
  }

  @Get('summary')
  summary(@CurrentAuth() ctx: AuthContext) {
    return this.clients.summary(ctx);
  }

  @Get('managers')
  managers(@CurrentAuth() ctx: AuthContext) {
    if (!canManageClients(ctx)) throw Errors.forbidden();
    return this.clients.managers();
  }

  /** Проверка дублей во время ввода — менеджер видит совпадение до нажатия «Сохранить» (№88). */
  @Post('check-duplicates')
  @HttpCode(200)
  async duplicates(@CurrentAuth() ctx: AuthContext, @Body() body: unknown) {
    const { excludeId, ...input } = parseBody(DupBody, body);
    return this.clients.findDuplicates(ctx, input, excludeId);
  }

  @Post('transfer')
  @HttpCode(200)
  async bulkTransfer(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(BulkTransferBody, body);
    return { moved: await this.clients.transfer(ctx, b.clientIds, b.toManagerId, b.reason, ip) };
  }

  @Post()
  create(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { managerId, acceptNameMatch, ...input } = parseBody(CreateBody, body);
    return this.clients.create(ctx, input, managerId ?? null, acceptNameMatch, ip);
  }

  @Get(':id')
  card(@CurrentAuth() ctx: AuthContext, @Param('id') id: string) {
    return this.clients.card(ctx, id);
  }

  @Patch(':id')
  @HttpCode(204)
  async update(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const { version, acceptNameMatch, ...input } = parseBody(UpdateBody, body);
    await this.clients.update(ctx, id, input, version, acceptNameMatch, ip);
  }

  @Post(':id/confirm')
  @HttpCode(204)
  async confirm(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.clients.confirm(ctx, id, parseBody(ConfirmBody, body).managerId, ip);
  }

  @Post(':id/reject')
  @HttpCode(204)
  async reject(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.clients.reject(ctx, id, parseBody(RejectBody, body).reason, ip);
  }

  @Post(':id/transfer')
  @HttpCode(204)
  async transfer(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(TransferBody, body);
    await this.clients.transfer(ctx, [id], b.toManagerId, b.reason, ip);
  }

  @Post(':id/access-request')
  @HttpCode(204)
  async requestAccess(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.requests.request(ctx, id, parseBody(RequestBody, body).comment, ip);
  }

  // ---------- Филиалы ----------

  @Post(':id/branches')
  async addBranch(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    return { id: await this.details.addBranch(ctx, id, parseBody(BranchBody, body), ip) };
  }

  @Patch(':id/branches/:bid')
  @HttpCode(204)
  async updateBranch(
    @CurrentAuth() ctx: AuthContext,
    @Param('id') id: string,
    @Param('bid') bid: string,
    @Body() body: unknown,
    @ClientIp() ip: string | null,
  ) {
    await this.details.updateBranch(ctx, id, bid, parseBody(BranchBody, body), ip);
  }

  @Put(':id/branches/:bid/manager')
  @HttpCode(204)
  async branchManager(
    @CurrentAuth() ctx: AuthContext,
    @Param('id') id: string,
    @Param('bid') bid: string,
    @Body() body: unknown,
    @ClientIp() ip: string | null,
  ) {
    await this.details.setBranchManager(ctx, id, bid, parseBody(BranchManagerBody, body).managerId, ip);
  }

  @Post(':id/branches/:bid/archive')
  @HttpCode(204)
  async archiveBranch(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Param('bid') bid: string, @ClientIp() ip: string | null) {
    await this.details.archiveBranch(ctx, id, bid, ip);
  }

  // ---------- Контакты ----------

  @Post(':id/contacts')
  async addContact(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    return { id: await this.details.addContact(ctx, id, parseBody(ContactBody, body), ip) };
  }

  @Patch(':id/contacts/:cid')
  @HttpCode(204)
  async updateContact(
    @CurrentAuth() ctx: AuthContext,
    @Param('id') id: string,
    @Param('cid') cid: string,
    @Body() body: unknown,
    @ClientIp() ip: string | null,
  ) {
    await this.details.updateContact(ctx, id, cid, parseBody(ContactBody, body), ip);
  }

  @Delete(':id/contacts/:cid')
  @HttpCode(204)
  async removeContact(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Param('cid') cid: string, @ClientIp() ip: string | null) {
    await this.details.removeContact(ctx, id, cid, ip);
  }

  // ---------- Водители ----------

  @Post(':id/drivers')
  async addDriver(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    return { id: await this.details.addDriver(ctx, id, parseBody(DriverBody, body), ip) };
  }

  @Patch(':id/drivers/:did')
  @HttpCode(204)
  async updateDriver(
    @CurrentAuth() ctx: AuthContext,
    @Param('id') id: string,
    @Param('did') did: string,
    @Body() body: unknown,
    @ClientIp() ip: string | null,
  ) {
    await this.details.updateDriver(ctx, id, did, parseBody(DriverBody, body), ip);
  }

  @Delete(':id/drivers/:did')
  @HttpCode(204)
  async removeDriver(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Param('did') did: string, @ClientIp() ip: string | null) {
    await this.details.removeDriver(ctx, id, did, ip);
  }

  // ---------- Разговоры ----------

  @Post(':id/calls')
  @HttpCode(204)
  async logCall(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.details.logCall(ctx, id, parseBody(CallBody, body), ip);
  }
}

/** Запросы на чужих клиентов и доступ к базе — владелец и главный менеджер (№26, №29). */
@Controller('client-access')
@RequirePermission('clients.all')
export class ClientAccessController {
  constructor(private readonly requests: ClientRequestsService) {}

  @Get('requests')
  pending(@CurrentAuth() ctx: AuthContext) {
    return this.requests.pendingRequests(ctx);
  }

  @Post('requests/:id/decide')
  @HttpCode(204)
  async decide(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(DecideBody, body);
    await this.requests.decide(ctx, id, b.decision, b.comment, ip);
  }

  @Get('grants')
  grants(@CurrentAuth() ctx: AuthContext) {
    return this.requests.grants(ctx);
  }

  @Post('grants')
  async grant(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    return { id: await this.requests.grant(ctx, parseBody(GrantBody, body), ip) };
  }

  @Post('grants/:id/revoke')
  @HttpCode(204)
  async revoke(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @ClientIp() ip: string | null) {
    await this.requests.revoke(ctx, id, ip);
  }
}
