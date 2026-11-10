import { ROLES, type Role } from '@mars/shared';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PASSWORD, clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type Agent, type CreatedUser, type TestApp } from './helpers';
import { pricedProduct } from './orders-helpers';

function xlsxText(buf: Buffer): string {
  let out = '';
  let i = 0;
  while (buf.readUInt32LE(i) === 0x04034b50) {
    const size = buf.readUInt32LE(i + 18);
    const start = i + 30 + buf.readUInt16LE(i + 26) + buf.readUInt16LE(i + 28);
    out += inflateRawSync(buf.subarray(start, start + size)).toString('utf8');
    i = start + size;
  }
  return out;
}
const binary = (r: import('supertest').Test) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });

/** Шаг 9, блок 5 (docs/18, У9-23): резервные копии и прайс-лист Excel/PDF. Копии — тестовой базы во временную папку. */
describe('резервные копии и прайс-лист', () => {
  let t: TestApp;
  const agents = {} as Record<Role, Agent>;
  const users = {} as Record<Role, CreatedUser>;
  const dir = mkdtempSync(join(tmpdir(), 'mars-bk-'));
  const mirror = mkdtempSync(join(tmpdir(), 'mars-mirror-'));

  beforeAll(async () => {
    process.env.BACKUP_DIR = dir;
    t = await createTestApp();
    await clearAttempts(t.pool);
    users.owner = await ensureOwner(t.pool);
    agents.owner = await loginAs(t.app, users.owner.login, users.owner.password);
    for (const role of ROLES.filter((r) => r !== 'owner')) {
      users[role] = await createUser(t.pool, role);
      agents[role] = await loginAs(t.app, users[role].login, PASSWORD);
    }
  });
  afterAll(async () => {
    await t?.close();
    delete process.env.BACKUP_DIR;
    rmSync(dir, { recursive: true, force: true });
    rmSync(mirror, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
  });

  it('копии — только владелец; ручная копия с контрольной суммой, второй папкой и проверкой восстановления', async () => {
    for (const role of ROLES.filter((r) => r !== 'owner')) {
      expect((await agents[role].get('/api/backups')).status, role).toBe(403);
      expect((await agents[role].post('/api/backups')).status, role).toBe(403);
    }
    const o = agents.owner;
    expect((await o.get('/api/backups').expect(200)).body).toMatchObject({ dir, keep: 0, mirrorDir: '' });
    // Неверная вторая папка не принимается
    await o.put('/api/backups/settings').send({ mirrorDir: 'relative/path', keep: 0 }).expect(400);
    await o.put('/api/backups/settings').send({ mirrorDir: dir, keep: 0 }).expect(400);
    await o.put('/api/backups/settings').send({ mirrorDir: mirror, keep: 0 }).expect(200);
    const b = (await o.post('/api/backups').expect(201)).body;
    expect(b).toMatchObject({ kind: 'manual', status: 'ok', mirrorStatus: 'ok', verifyStatus: 'ok' });
    expect(b.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(join(dir, b.file))).toBe(true);
    expect(existsSync(join(dir, `${b.file}.sha256`))).toBe(true);
    expect(existsSync(join(mirror, b.file))).toBe(true);
    // Повторная проверка восстановления
    expect((await o.post(`/api/backups/${b.id}/verify`).expect(201)).body.verifyStatus).toBe('ok');
    const { rows } = await t.pool.query(`select action from audit_log where object_id = $1 order by id`, [b.id]);
    expect(rows.map((r) => r.action)).toEqual(['backup.created', 'backup.verified', 'backup.verified']);
  }, 180_000);

  it('без правила хранения старые копии не удаляются; правило «хранить 1» — удаляет лишние (У9-23)', async () => {
    const o = agents.owner;
    await o.put('/api/backups/settings').send({ mirrorDir: '', keep: 0 }).expect(200);
    await o.post('/api/backups').expect(201);
    const before = readdirSync(dir).filter((f) => f.endsWith('.dump')).length;
    expect(before).toBeGreaterThanOrEqual(2);
    await o.put('/api/backups/settings').send({ mirrorDir: '', keep: 1 }).expect(200);
    await o.post('/api/backups').expect(201);
    expect(readdirSync(dir).filter((f) => f.endsWith('.dump'))).toHaveLength(1);
    const ov = (await o.get('/api/backups').expect(200)).body;
    expect(ov.keep).toBe(1);
    expect(ov.items.filter((x: { file: string | null }) => x.file).length).toBe(1);
    const { rows } = await t.pool.query(`select old_values, new_values from audit_log where action = 'settings.changed' and object_id = 'backup_keep' order by id desc limit 1`);
    expect(rows[0]).toMatchObject({ old_values: { backup_keep: 0 }, new_values: { backup_keep: 1 } });
    await o.put('/api/backups/settings').send({ mirrorDir: '', keep: 0 }).expect(200);
  }, 300_000);

  it('прайс-лист Excel и PDF: три варианта, только сумы, без себестоимости; резчик — нет (R-171, R-172)', async () => {
    const g = await pricedProduct(agents.chief_manager, 'roll_paper', { basePrice: 12_345 });
    const r = await agents.chief_manager.post('/api/stock/receipts').send({ groups: [{ ...g, units: [{ weightKg: '512.3' }] }] }).expect(201);
    const units = (await agents.warehouse.get(`/api/stock/receipts/${r.body.id}`)).body.groups[0].units as Array<{ id: string; declaredKg: string }>;
    await agents.warehouse.post(`/api/stock/receipts/${r.body.id}/confirm`).send({ lines: units.map((u) => ({ unitId: u.id, actualKg: u.declaredKg })) }).expect(204);
    const unit = (await agents.chief_manager.get(`/api/stock/units/${units[0]!.id}`)).body.number as string;
    await agents.cutter.get('/api/price-list').expect(403);
    const prices = xlsxText((await binary(agents.manager.get('/api/price-list?mode=prices&format=xlsx')).expect(200)).body);
    expect(prices).toContain('<v>12345</v>');
    expect(prices).not.toContain(unit);
    const stock = xlsxText((await binary(agents.cashier.get('/api/price-list?mode=stock&format=xlsx')).expect(200)).body);
    expect(stock).toContain('<v>512.3</v>');
    const each = xlsxText((await binary(agents.manager.get('/api/price-list?mode=units&format=xlsx')).expect(200)).body);
    expect(each).toContain(unit);
    expect(`${prices}${stock}${each}`).not.toMatch(/cost|USD|себестоим/i);
    const pdf = await binary(agents.manager.get('/api/price-list?mode=stock&format=pdf'));
    if (pdf.status !== 503) expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
  }, 60_000);
});
