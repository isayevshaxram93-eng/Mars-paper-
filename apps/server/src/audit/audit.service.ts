import { Inject, Injectable } from '@nestjs/common';
import type { AuditAction, AuditEntry } from '@mars/shared';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database } from '../db/client';
import type { Executor } from '../db/db.types';
import { DB } from '../db/db.tokens';
import { auditLog, clients, users } from '../db/schema';


export interface AuditRecord {
  actorId: string | null;
  action: AuditAction;
  objectType?: 'user' | 'client' | 'product' | 'receipt' | 'unit' | 'reservation' | 'order' | 'sheet_batch' | 'settings' | 'payment' | 'refund' | 'waybill' | 'invoice' | 'backup' | 'report';
  objectId?: string;
  oldValues?: Record<string, unknown>;
  newValues?: Record<string, unknown>;
  reason?: string;
  ip?: string | null;
}

/**
 * Журнал важных действий (№83). Запись делается в той же транзакции, что и само
 * действие: нет действия без записи и записи без действия. Пароли в журнал не попадают.
 */
@Injectable()
export class AuditService {
  constructor(@Inject(DB) private readonly db: Database) {}

  async write(exec: Executor, rec: AuditRecord): Promise<void> {
    await exec.insert(auditLog).values({
      actorId: rec.actorId,
      action: rec.action,
      objectType: rec.objectType ?? null,
      objectId: rec.objectId ?? null,
      oldValues: rec.oldValues ?? null,
      newValues: rec.newValues ?? null,
      reason: rec.reason ?? null,
      ip: rec.ip ?? null,
    });
  }

  /** Записи от новых к старым, страницами. */
  async list(opts: { before?: string; limit: number; objectId?: string }): Promise<AuditEntry[]> {
    const actor = alias(users, 'actor');
    const target = alias(users, 'target');
    const rows = await this.db
      .select({
        id: auditLog.id,
        at: auditLog.at,
        actorId: auditLog.actorId,
        actorName: actor.fullName,
        action: auditLog.action,
        objectType: auditLog.objectType,
        objectId: auditLog.objectId,
        // Название товара для журнала: «GAMA FBB 230 г/м²».
        objectName: sql<string | null>`coalesce(${target.fullName}, ${clients.name},
          case when ${auditLog.objectType} = 'product' then (
            select concat_ws(' ', m.name, t.name, case when p.density_gsm is not null then p.density_gsm || ' г/м²' end)
              from products p join manufacturers m on m.id = p.manufacturer_id join material_types t on t.id = p.type_id
             where p.id::text = ${auditLog.objectId}) end)`,
        oldValues: auditLog.oldValues,
        newValues: auditLog.newValues,
        reason: auditLog.reason,
        ip: auditLog.ip,
      })
      .from(auditLog)
      .leftJoin(actor, eq(actor.id, auditLog.actorId))
      .leftJoin(
        target,
        and(eq(auditLog.objectType, 'user'), eq(sql`${target.id}::text`, auditLog.objectId)),
      )
      .leftJoin(clients, and(eq(auditLog.objectType, 'client'), eq(sql`${clients.id}::text`, auditLog.objectId)))
      .where(
        and(
          opts.before ? lt(auditLog.id, Number(opts.before)) : undefined,
          opts.objectId ? eq(auditLog.objectId, opts.objectId) : undefined,
        ),
      )
      .orderBy(desc(auditLog.id))
      .limit(opts.limit);

    return rows.map((r) => ({
      id: String(r.id),
      at: r.at.toISOString(),
      actorId: r.actorId,
      actorName: r.actorName,
      action: r.action,
      objectType: r.objectType,
      objectId: r.objectId,
      objectName: r.objectName,
      details:
        r.oldValues || r.newValues || r.reason
          ? { ...(r.oldValues ? { old: r.oldValues } : {}), ...(r.newValues ? { new: r.newValues } : {}), ...(r.reason ? { reason: r.reason } : {}) }
          : null,
      ip: r.ip,
    }));
  }
}
