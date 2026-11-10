import { HttpStatus, Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type { BackupView, BackupsOverview } from '@mars/shared';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { AppError, Errors } from '../common/errors';
import { APP_ENV } from '../config/config.module';
import type { Env } from '../config/env';
import type { Database } from '../db/client';
import { DB, PG_POOL } from '../db/db.tokens';
import { projectRoot } from '../documents/pdf.service';

const HOUR = 3_600_000;
const UUID = /^[0-9a-f-]{36}$/i;

const sha256 = (file: string) =>
  new Promise<string>((ok, fail) => {
    const h = createHash('sha256');
    createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('end', () => ok(h.digest('hex')))
      .on('error', fail);
  });

/** Запуск служебного скрипта (scripts/*.mjs) тем же Node.js; ответ — строка JSON. */
function runScript(script: string, args: string[], timeoutMs: number): Promise<Record<string, unknown>> {
  return new Promise((ok, fail) => {
    execFile(process.execPath, [join(projectRoot(), 'scripts', script), ...args, '--json'], { cwd: projectRoot(), timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      const out = String(stdout).trim().split(/\r?\n/).pop() ?? '';
      if (err) return fail(new Error((String(stderr).trim().split(/\r?\n/).pop() || err.message).slice(0, 500)));
      try {
        ok(JSON.parse(out));
      } catch {
        fail(new Error(`Неожиданный ответ: ${out.slice(0, 200)}`));
      }
    });
  });
}

/**
 * Резервные копии (№40, ТЗ 1.1 раздел 3.9; У9-23): автоматически каждые 6 часов, пока программа
 * работает, и вручную владельцем. После копии — вторая копия в папку на другом диске или сервере
 * (если задана) и проверка восстановления во временную базу. Старые копии удаляются только по
 * правилу хранения, заданному владельцем; без правила — не удаляются.
 */
@Injectable()
export class BackupsService implements OnModuleInit, OnApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_ENV) private readonly env: Env,
    private readonly audit: AuditService,
  ) {}

  private get dir(): string {
    return isAbsolute(this.env.BACKUP_DIR) ? this.env.BACKUP_DIR : resolve(projectRoot(), this.env.BACKUP_DIR);
  }

  private get database(): string {
    const url = this.env.NODE_ENV === 'test' ? this.env.TEST_DATABASE_URL! : this.env.DATABASE_URL;
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  }

  onModuleInit() {
    if (this.env.NODE_ENV === 'test' || this.env.BACKUP_EVERY_HOURS <= 0) return;
    // Проверка раз в 10 минут: прошло ли 6 часов с последней удачной копии.
    this.timer = setInterval(() => void this.tick(), 10 * 60_000);
    this.timer.unref();
    setTimeout(() => void this.tick(), 60_000).unref();
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    try {
      const { rows } = await this.pool.query(`select max(started_at) as last from backups where status = 'ok'`);
      const last = rows[0]?.last ? new Date(rows[0].last).getTime() : 0;
      if (Date.now() - last >= this.env.BACKUP_EVERY_HOURS * HOUR) await this.run(null, 'auto', null);
    } catch {
      // Ошибка записана в список копий; следующая попытка — через 10 минут.
    }
  }

  private async setting(key: string): Promise<unknown> {
    const { rows } = await this.pool.query(`select value from app_settings where key = $1`, [key]);
    return rows[0]?.value;
  }

  /** Копия: файл и контрольная сумма → вторая папка → правило хранения → проверка восстановления. */
  async run(ctx: AuthContext | null, kind: 'auto' | 'manual', ip: string | null): Promise<BackupView> {
    if (this.busy) throw new AppError(HttpStatus.CONFLICT, 'CONFLICT', 'Копия уже создаётся');
    this.busy = true;
    const actor = ctx?.user.id ?? null;
    const { rows: r0 } = await this.pool.query(`insert into backups (kind, by_id) values ($1, $2) returning id`, [kind, actor]);
    const id: string = r0[0].id;
    try {
      let result: { file: string; bytes: number; sha256: string };
      try {
        await mkdir(this.dir, { recursive: true });
        result = (await runScript('backup.mjs', ['--db', this.database, '--dir', this.dir], 30 * 60_000)) as typeof result;
      } catch (err) {
        const msg = (err as Error).message;
        await this.pool.query(`update backups set status = 'failed', finished_at = now(), error = $2 where id = $1`, [id, msg]);
        await this.audit.write(this.db, { actorId: actor, action: 'backup.failed', objectType: 'backup', objectId: id, newValues: { kind, error: msg }, ip });
        throw new AppError(HttpStatus.SERVICE_UNAVAILABLE, 'BACKUP_FAILED', msg);
      }
      await this.pool.query(`update backups set status = 'ok', finished_at = now(), file = $2, bytes = $3, sha256 = $4 where id = $1`, [id, result.file, result.bytes, result.sha256]);
      await this.audit.write(this.db, { actorId: actor, action: 'backup.created', objectType: 'backup', objectId: id, newValues: { kind, file: basename(result.file), bytes: result.bytes }, ip });
      await this.mirror(id, result.file, result.sha256);
      await this.retention();
      await this.verify(id, null);
      return this.one(id);
    } finally {
      this.busy = false;
    }
  }

  /** Вторая копия на другом диске или сервере: файл копируется и проверяется по контрольной сумме. */
  private async mirror(id: string, file: string, hash: string) {
    const dir = String((await this.setting('backup_mirror_dir')) ?? '').trim();
    if (!dir) return;
    try {
      await mkdir(dir, { recursive: true });
      const target = join(dir, basename(file));
      await copyFile(file, target);
      await copyFile(`${file}.sha256`, `${target}.sha256`);
      if ((await sha256(target)) !== hash) throw new Error('Контрольная сумма второй копии не совпадает');
      await this.pool.query(`update backups set mirror_status = 'ok', mirror_path = $2 where id = $1`, [id, target]);
    } catch (err) {
      await this.pool.query(`update backups set mirror_status = 'failed', mirror_path = $2, mirror_error = $3 where id = $1`, [id, dir, (err as Error).message.slice(0, 500)]);
    }
  }

  /** Правило хранения: только если владелец задал «хранить последние N»; иначе ничего не удаляется. */
  private async retention() {
    const keep = Number((await this.setting('backup_keep')) ?? 0);
    if (!Number.isSafeInteger(keep) || keep <= 0) return;
    const { rows } = await this.pool.query(`select id, file from backups where status = 'ok' and file is not null order by started_at desc offset $1`, [keep]);
    for (const r of rows) {
      if (r.file.startsWith(this.dir)) {
        await rm(r.file, { force: true });
        await rm(`${r.file}.sha256`, { force: true });
      }
      await this.pool.query(`update backups set file = null, error = coalesce(error, 'Удалена по правилу хранения') where id = $1`, [r.id]);
    }
  }

  /** Проверка восстановления: копия разворачивается во временную базу, проверяется и удаляется. */
  async verify(id: string, ctx: AuthContext | null): Promise<BackupView> {
    if (!UUID.test(id)) throw Errors.notFound();
    const b = await this.one(id);
    if (b.status !== 'ok' || !b.file) throw Errors.badRequest('Копии нет или она не создана');
    await this.pool.query(`update backups set verify_status = 'running' where id = $1`, [id]);
    try {
      const { rows } = await this.pool.query(`select file from backups where id = $1`, [id]);
      const r = await runScript('verify-backup.mjs', [rows[0].file], 30 * 60_000);
      await this.pool.query(`update backups set verify_status = 'ok', verified_at = now(), verify_error = null where id = $1`, [id]);
      await this.audit.write(this.db, { actorId: ctx?.user.id ?? null, action: 'backup.verified', objectType: 'backup', objectId: id, newValues: { ok: true, ...r } });
    } catch (err) {
      await this.pool.query(`update backups set verify_status = 'failed', verified_at = now(), verify_error = $2 where id = $1`, [id, (err as Error).message.slice(0, 500)]);
      await this.audit.write(this.db, { actorId: ctx?.user.id ?? null, action: 'backup.verified', objectType: 'backup', objectId: id, newValues: { ok: false, error: (err as Error).message.slice(0, 200) } });
    }
    return this.one(id);
  }

  private view = (r: Record<string, unknown>): BackupView => ({
    id: r.id as string,
    kind: r.kind as BackupView['kind'],
    status: r.status as BackupView['status'],
    startedAt: (r.started_at as Date).toISOString(),
    finishedAt: (r.finished_at as Date | null)?.toISOString() ?? null,
    by: (r.by_name as string) ?? null,
    file: r.file ? basename(r.file as string) : null,
    bytes: r.bytes == null ? null : Number(r.bytes),
    sha256: (r.sha256 as string) ?? null,
    error: (r.error as string) ?? null,
    mirrorStatus: r.mirror_status as BackupView['mirrorStatus'],
    mirrorPath: (r.mirror_path as string) ?? null,
    mirrorError: (r.mirror_error as string) ?? null,
    verifyStatus: r.verify_status as BackupView['verifyStatus'],
    verifiedAt: (r.verified_at as Date | null)?.toISOString() ?? null,
    verifyError: (r.verify_error as string) ?? null,
  });

  private async one(id: string): Promise<BackupView> {
    const { rows } = await this.pool.query(`select b.*, u.full_name as by_name from backups b left join users u on u.id = b.by_id where b.id = $1`, [id]);
    if (!rows[0]) throw Errors.notFound();
    return this.view(rows[0]);
  }

  async overview(): Promise<BackupsOverview> {
    const { rows } = await this.pool.query(`select b.*, u.full_name as by_name from backups b left join users u on u.id = b.by_id order by b.started_at desc limit 100`);
    const last = rows.find((r) => r.status === 'ok');
    const { rows: s } = await this.pool.query(
      `select s.key, s.value, u.full_name from app_settings s left join users u on u.id = s.updated_by where s.key in ('backup_mirror_dir', 'backup_keep') order by s.updated_at desc`,
    );
    const val = (k: string) => s.find((x) => x.key === k)?.value;
    return {
      items: rows.map(this.view),
      dir: this.dir,
      everyHours: this.env.BACKUP_EVERY_HOURS,
      nextAt: this.env.BACKUP_EVERY_HOURS > 0 ? new Date((last ? new Date(last.started_at).getTime() : Date.now()) + this.env.BACKUP_EVERY_HOURS * HOUR).toISOString() : null,
      mirrorDir: String(val('backup_mirror_dir') ?? ''),
      keep: Number(val('backup_keep') ?? 0),
      updatedBy: s[0]?.full_name ?? null,
    };
  }

  /** Вторая папка и правило хранения — владелец; папка проверяется пробной записью. */
  async saveSettings(ctx: AuthContext, input: { mirrorDir: string; keep: number }, ip: string | null): Promise<BackupsOverview> {
    const dir = input.mirrorDir.trim();
    if (dir) {
      if (!isAbsolute(dir)) throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Укажите полный путь к папке', { fields: { mirrorDir: 'absolute' } });
      if (resolve(dir) === resolve(this.dir)) throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Это та же папка, что и основная', { fields: { mirrorDir: 'same' } });
      try {
        await mkdir(dir, { recursive: true });
        const probe = join(dir, `.mars-probe-${Date.now()}`);
        await writeFile(probe, 'ok');
        await rm(probe, { force: true });
      } catch {
        throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'В эту папку нельзя записать', { fields: { mirrorDir: 'write' } });
      }
    }
    const before = await this.overview();
    await this.db.transaction(async (tx) => {
      for (const [key, value, old] of [
        ['backup_mirror_dir', dir, before.mirrorDir],
        ['backup_keep', input.keep, before.keep],
      ] as const) {
        if (value === old) continue;
        await tx.execute(sql`
          insert into app_settings (key, value, updated_at, updated_by) values (${key}, ${JSON.stringify(value)}::jsonb, now(), ${ctx.user.id})
          on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`);
        await this.audit.write(tx, { actorId: ctx.user.id, action: 'settings.changed', objectType: 'settings', objectId: key, oldValues: { [key]: old }, newValues: { [key]: value }, ip });
      }
    });
    return this.overview();
  }

  existsDir(): boolean {
    return existsSync(this.dir);
  }
}
