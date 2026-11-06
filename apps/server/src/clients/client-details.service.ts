import { Inject, Injectable } from '@nestjs/common';
import { normalizePhone, type CallResult, type ContactRole } from '@mars/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Pool } from 'pg';
import type { AuditAction } from '@mars/shared';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { Errors } from '../common/errors';
import type { Database } from '../db/client';
import { DB, PG_POOL } from '../db/db.tokens';
import { clientBranches, clientCalls, clientContacts, clientDrivers, clients } from '../db/schema';
import { requireAccess } from './client-access';
import { ClientsService } from './clients.service';

export interface BranchInput {
  name: string;
  address: string | null;
}
export interface ContactInput {
  fullName: string;
  position: string | null;
  phone: string | null;
  roles: ContactRole[];
  branchId: string | null;
}
export interface DriverInput {
  fullName: string;
  phone: string | null;
  vehiclePlate: string | null;
}
export interface CallInput {
  result: CallResult;
  comment: string | null;
  nextContactDate: string | null;
}

const UUID = /^[0-9a-f-]{36}$/i;
const clean = (v: string | null | undefined) => v?.trim().replace(/\s+/g, ' ') || null;
const phone = (v: string | null) => (v ? normalizePhone(v) : null);
/** Госномер в одном виде: «01 a 123 bc» → «01 A 123 BC». */
const plate = (v: string | null) => clean(v)?.toUpperCase() ?? null;

/**
 * Филиалы (№90–91), контакты (№89), водители (№78) и история разговоров (К3-4).
 * Удаление — только скрытие: будущие заказы и накладные сохраняют ссылки.
 */
@Injectable()
export class ClientDetailsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
    private readonly clients: ClientsService,
  ) {}

  private async log(
    ctx: AuthContext,
    clientId: string,
    action: AuditAction,
    ip: string | null,
    oldValues?: Record<string, unknown>,
    newValues?: Record<string, unknown>,
  ) {
    await this.audit.write(this.db, { actorId: ctx.user.id, action, objectType: 'client', objectId: clientId, oldValues, newValues, ip });
  }

  private async activeClient(clientId: string): Promise<void> {
    const [c] = await this.db.select({ s: clients.status }).from(clients).where(eq(clients.id, clientId));
    if (c?.s === 'rejected') throw Errors.forbidden();
  }

  // ---------- Филиалы ----------

  async addBranch(ctx: AuthContext, clientId: string, input: BranchInput, ip: string | null): Promise<string> {
    await requireAccess(this.pool, ctx, clientId, 'edit');
    await this.activeClient(clientId);
    const values = { name: clean(input.name)!, address: clean(input.address) };
    const [row] = await this.db.insert(clientBranches).values({ clientId, ...values }).returning({ id: clientBranches.id });
    await this.log(ctx, clientId, 'client.branch_added', ip, undefined, { branchId: row!.id, ...values });
    return row!.id;
  }

  private async branch(clientId: string, branchId: string) {
    if (!UUID.test(branchId)) throw Errors.notFound();
    const [b] = await this.db
      .select()
      .from(clientBranches)
      .where(and(eq(clientBranches.id, branchId), eq(clientBranches.clientId, clientId), isNull(clientBranches.archivedAt)));
    if (!b) throw Errors.notFound();
    return b;
  }

  async updateBranch(ctx: AuthContext, clientId: string, branchId: string, input: BranchInput, ip: string | null): Promise<void> {
    await requireAccess(this.pool, ctx, clientId, 'edit');
    const before = await this.branch(clientId, branchId);
    const values = { name: clean(input.name)!, address: clean(input.address) };
    await this.db.update(clientBranches).set({ ...values, updatedAt: new Date() }).where(eq(clientBranches.id, branchId));
    await this.log(ctx, clientId, 'client.branch_updated', ip, { branchId, name: before.name, address: before.address }, { branchId, ...values });
  }

  /**
   * Свой менеджер филиала (№91): филиалы одной компании можно закрепить за разными менеджерами.
   * Пусто — филиал ведёт ответственный менеджер клиента. Только владелец и главный менеджер.
   */
  async setBranchManager(ctx: AuthContext, clientId: string, branchId: string, managerId: string | null, ip: string | null): Promise<void> {
    await requireAccess(this.pool, ctx, clientId, 'manage');
    if (managerId) await this.clients.assertManager(managerId);
    await this.db.transaction(async (tx) => {
      const [before] = await tx
        .select()
        .from(clientBranches)
        .where(and(eq(clientBranches.id, branchId), eq(clientBranches.clientId, clientId), isNull(clientBranches.archivedAt)))
        .for('update');
      if (!before) throw Errors.notFound();
      if (before.responsibleManagerId === managerId) return;
      await tx.update(clientBranches).set({ responsibleManagerId: managerId, updatedAt: new Date() }).where(eq(clientBranches.id, branchId));
      await this.clients.recordTransfer(tx, ctx, clientId, branchId, before.responsibleManagerId, managerId, null, ip);
    });
  }

  async archiveBranch(ctx: AuthContext, clientId: string, branchId: string, ip: string | null): Promise<void> {
    await requireAccess(this.pool, ctx, clientId, 'edit');
    const before = await this.branch(clientId, branchId);
    await this.db.transaction(async (tx) => {
      await tx.update(clientBranches).set({ archivedAt: new Date(), updatedAt: new Date() }).where(eq(clientBranches.id, branchId));
      // Контакты закрытого филиала остаются у клиента, без привязки к филиалу.
      await tx.update(clientContacts).set({ branchId: null, updatedAt: new Date() }).where(eq(clientContacts.branchId, branchId));
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'client.branch_archived',
        objectType: 'client',
        objectId: clientId,
        oldValues: { branchId, name: before.name },
        ip,
      });
    });
  }

  // ---------- Контакты ----------

  private async checkBranch(clientId: string, branchId: string | null) {
    if (branchId) await this.branch(clientId, branchId);
  }

  private contactValues(input: ContactInput) {
    return {
      fullName: clean(input.fullName)!,
      position: clean(input.position),
      phone: phone(input.phone),
      roles: [...new Set(input.roles)].sort(),
      branchId: input.branchId,
    };
  }

  async addContact(ctx: AuthContext, clientId: string, input: ContactInput, ip: string | null): Promise<string> {
    await requireAccess(this.pool, ctx, clientId, 'work');
    await this.activeClient(clientId);
    await this.checkBranch(clientId, input.branchId);
    const values = this.contactValues(input);
    const [row] = await this.db.insert(clientContacts).values({ clientId, ...values }).returning({ id: clientContacts.id });
    await this.log(ctx, clientId, 'client.contact_added', ip, undefined, { contactId: row!.id, ...values });
    return row!.id;
  }

  private async contact(clientId: string, id: string) {
    if (!UUID.test(id)) throw Errors.notFound();
    const [c] = await this.db
      .select()
      .from(clientContacts)
      .where(and(eq(clientContacts.id, id), eq(clientContacts.clientId, clientId), isNull(clientContacts.archivedAt)));
    if (!c) throw Errors.notFound();
    return c;
  }

  async updateContact(ctx: AuthContext, clientId: string, id: string, input: ContactInput, ip: string | null): Promise<void> {
    await requireAccess(this.pool, ctx, clientId, 'work');
    const before = await this.contact(clientId, id);
    await this.checkBranch(clientId, input.branchId);
    const values = this.contactValues(input);
    await this.db.update(clientContacts).set({ ...values, updatedAt: new Date() }).where(eq(clientContacts.id, id));
    await this.log(
      ctx,
      clientId,
      'client.contact_updated',
      ip,
      { contactId: id, fullName: before.fullName, position: before.position, phone: before.phone, roles: before.roles },
      { contactId: id, ...values },
    );
  }

  async removeContact(ctx: AuthContext, clientId: string, id: string, ip: string | null): Promise<void> {
    await requireAccess(this.pool, ctx, clientId, 'work');
    const before = await this.contact(clientId, id);
    await this.db.update(clientContacts).set({ archivedAt: new Date(), updatedAt: new Date() }).where(eq(clientContacts.id, id));
    await this.log(ctx, clientId, 'client.contact_removed', ip, { contactId: id, fullName: before.fullName, phone: before.phone });
  }

  // ---------- Водители (№78) ----------

  async addDriver(ctx: AuthContext, clientId: string, input: DriverInput, ip: string | null): Promise<string> {
    await requireAccess(this.pool, ctx, clientId, 'work');
    await this.activeClient(clientId);
    const values = { fullName: clean(input.fullName)!, phone: phone(input.phone), vehiclePlate: plate(input.vehiclePlate) };
    const [row] = await this.db.insert(clientDrivers).values({ clientId, ...values }).returning({ id: clientDrivers.id });
    await this.log(ctx, clientId, 'client.driver_added', ip, undefined, { driverId: row!.id, ...values });
    return row!.id;
  }

  private async driver(clientId: string, id: string) {
    if (!UUID.test(id)) throw Errors.notFound();
    const [d] = await this.db
      .select()
      .from(clientDrivers)
      .where(and(eq(clientDrivers.id, id), eq(clientDrivers.clientId, clientId), isNull(clientDrivers.archivedAt)));
    if (!d) throw Errors.notFound();
    return d;
  }

  async updateDriver(ctx: AuthContext, clientId: string, id: string, input: DriverInput, ip: string | null): Promise<void> {
    await requireAccess(this.pool, ctx, clientId, 'work');
    const before = await this.driver(clientId, id);
    const values = { fullName: clean(input.fullName)!, phone: phone(input.phone), vehiclePlate: plate(input.vehiclePlate) };
    await this.db.update(clientDrivers).set({ ...values, updatedAt: new Date() }).where(eq(clientDrivers.id, id));
    await this.log(
      ctx,
      clientId,
      'client.driver_updated',
      ip,
      { driverId: id, fullName: before.fullName, phone: before.phone, vehiclePlate: before.vehiclePlate },
      { driverId: id, ...values },
    );
  }

  async removeDriver(ctx: AuthContext, clientId: string, id: string, ip: string | null): Promise<void> {
    await requireAccess(this.pool, ctx, clientId, 'work');
    const before = await this.driver(clientId, id);
    await this.db.update(clientDrivers).set({ archivedAt: new Date(), updatedAt: new Date() }).where(eq(clientDrivers.id, id));
    await this.log(ctx, clientId, 'client.driver_removed', ip, { driverId: id, fullName: before.fullName, vehiclePlate: before.vehiclePlate });
  }

  // ---------- История разговоров (К3-4, П-18) ----------

  /** Результат разговора и необязательная дата следующего контакта — без напоминаний и календаря (№87). */
  async logCall(ctx: AuthContext, clientId: string, input: CallInput, ip: string | null): Promise<void> {
    await requireAccess(this.pool, ctx, clientId, 'work');
    const [c] = await this.db.select({ s: clients.status }).from(clients).where(eq(clients.id, clientId));
    if (c?.s !== 'active') throw Errors.badRequest('Разговор записывается только для клиента в базе');
    if (input.nextContactDate) {
      const { rows } = await this.pool.query(`select $1::date >= (now() at time zone 'Asia/Tashkent')::date as ok`, [input.nextContactDate]);
      if (!rows[0]?.ok) throw Errors.badRequest('Дата следующего контакта уже прошла');
    }
    const comment = input.comment?.trim() || null;
    await this.db.transaction(async (tx) => {
      await tx.insert(clientCalls).values({ clientId, byId: ctx.user.id, result: input.result, comment, nextContactDate: input.nextContactDate });
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'client.call_logged',
        objectType: 'client',
        objectId: clientId,
        newValues: { result: input.result, ...(comment ? { comment } : {}), ...(input.nextContactDate ? { nextContactDate: input.nextContactDate } : {}) },
        ip,
      });
    });
  }
}
