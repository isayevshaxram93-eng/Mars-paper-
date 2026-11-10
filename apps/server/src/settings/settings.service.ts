import { Inject, Injectable } from '@nestjs/common';
import {
  DEFAULT_PAYMENT_REMINDER_DAYS,
  DEFAULT_REMINDER_TEMPLATES,
  DEFAULT_RESERVE_DAYS,
  DEFAULT_SHEET_COUNT_TOLERANCE,
  EMPTY_REQUISITES,
  REQUISITE_FIELDS,
  type AppSettingsView,
  type PublicSettings,
  type ReminderTemplates,
  type Requisites,
} from '@mars/shared';
import { sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import type { Database } from '../db/client';
import { DB } from '../db/db.tokens';
import type { Tx } from '../db/db.types';

/** Ключи настроек в app_settings (У9-17). */
const KEYS = {
  company: 'company_requisites',
  sheetCountTolerance: 'sheet_count_tolerance',
  reminderTemplates: 'reminder_templates',
  reserveDaysDefault: 'reserve_days_default',
  paymentReminderDays: 'payment_reminder_days',
} as const;
type Key = keyof typeof KEYS;

export type SettingsPatch = Partial<Pick<AppSettingsView, 'company' | 'sheetCountTolerance' | 'reminderTemplates' | 'reserveDaysDefault' | 'paymentReminderDays'>>;

const requisites = (v: unknown): Requisites => {
  const out = { ...EMPTY_REQUISITES };
  if (v && typeof v === 'object') for (const f of REQUISITE_FIELDS) out[f] = typeof (v as Record<string, unknown>)[f] === 'string' ? ((v as Record<string, string>)[f] ?? '') : '';
  return out;
};

/**
 * Настройки программы (У9-17): реквизиты, порог листов (Л-6), шаблоны WhatsApp, срок резерва по
 * умолчанию, срок предупреждения об оплате. Меняют владелец и главный менеджер; каждое изменение —
 * запись в журнале «было → стало». Значения действуют только на будущие операции: документы хранят
 * свой снимок реквизитов, заказы — свой срок резерва.
 */
@Injectable()
export class SettingsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  private async raw(tx?: Tx): Promise<Map<string, { value: unknown; at: Date; by: string | null }>> {
    const q = sql`select s.key, s.value, s.updated_at, u.full_name from app_settings s left join users u on u.id = s.updated_by`;
    const { rows } = tx ? await tx.execute<Record<string, unknown>>(q) : await this.db.execute<Record<string, unknown>>(q);
    return new Map(rows.map((r) => [r.key as string, { value: r.value, at: new Date(r.updated_at as string), by: (r.full_name as string) ?? null }]));
  }

  private parse(m: Map<string, { value: unknown }>): Omit<AppSettingsView, 'updatedAt'> {
    const tol = Number(m.get(KEYS.sheetCountTolerance)?.value);
    const days = Number(m.get(KEYS.reserveDaysDefault)?.value);
    const remind = Number(m.get(KEYS.paymentReminderDays)?.value);
    const tpl = m.get(KEYS.reminderTemplates)?.value as Partial<ReminderTemplates> | undefined;
    return {
      company: requisites(m.get(KEYS.company)?.value),
      sheetCountTolerance: Number.isSafeInteger(tol) && tol >= 0 ? tol : DEFAULT_SHEET_COUNT_TOLERANCE,
      reminderTemplates: {
        ru: typeof tpl?.ru === 'string' && tpl.ru.trim() ? tpl.ru : DEFAULT_REMINDER_TEMPLATES.ru,
        uz: typeof tpl?.uz === 'string' && tpl.uz.trim() ? tpl.uz : DEFAULT_REMINDER_TEMPLATES.uz,
      },
      reserveDaysDefault: days === 1 || days === 3 || days === 7 ? days : (DEFAULT_RESERVE_DAYS as 3),
      paymentReminderDays: Number.isSafeInteger(remind) && remind >= 0 ? remind : DEFAULT_PAYMENT_REMINDER_DAYS,
    };
  }

  async current(tx?: Tx): Promise<Omit<AppSettingsView, 'updatedAt'>> {
    return this.parse(await this.raw(tx));
  }

  async view(): Promise<AppSettingsView> {
    const m = await this.raw();
    const updatedAt: AppSettingsView['updatedAt'] = {};
    for (const [k, key] of Object.entries(KEYS)) {
      const r = m.get(key);
      if (r) updatedAt[k] = { at: r.at.toISOString(), by: r.by };
    }
    return { ...this.parse(m), updatedAt };
  }

  async publicView(): Promise<PublicSettings> {
    return { reserveDaysDefault: (await this.current()).reserveDaysDefault };
  }

  async sheetCountTolerance(tx?: Tx): Promise<number> {
    return (await this.current(tx)).sheetCountTolerance;
  }

  async company(tx?: Tx): Promise<Requisites> {
    return (await this.current(tx)).company;
  }

  /** Изменение настроек: по одной записи журнала на каждое изменённое значение. */
  async update(ctx: AuthContext, patch: SettingsPatch, ip: string | null): Promise<AppSettingsView> {
    await this.db.transaction(async (tx) => {
      // Одновременные изменения настроек идут по очереди.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('app-settings'))`);
      const before = await this.current(tx);
      for (const k of Object.keys(patch) as Key[]) {
        const next = patch[k];
        if (next === undefined) continue;
        const old = before[k];
        if (JSON.stringify(old) === JSON.stringify(next)) continue;
        await tx.execute(sql`
          insert into app_settings (key, value, updated_at, updated_by) values (${KEYS[k]}, ${JSON.stringify(next)}::jsonb, now(), ${ctx.user.id})
          on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`);
        await this.audit.write(tx, { actorId: ctx.user.id, action: 'settings.changed', objectType: 'settings', objectId: KEYS[k], oldValues: { [k]: old }, newValues: { [k]: next }, ip });
      }
    });
    return this.view();
  }
}
