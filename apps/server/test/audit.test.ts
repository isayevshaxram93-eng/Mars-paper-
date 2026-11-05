import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearAttempts, createTestApp, createUser, ensureOwner, loginAs, type TestApp } from './helpers';

describe('журнал действий (№83)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
    await clearAttempts(t.pool);
  });
  afterAll(async () => {
    await t?.close();
  });

  it('запись журнала нельзя изменить, удалить или очистить — даже прямой командой базы', async () => {
    await createUser(t.pool, 'manager').then((u) => loginAs(t.app, u.login, 'Staff-test-pass-2026'));
    const { rows } = await t.pool.query<{ id: string }>('select id from audit_log order by id desc limit 1');
    const id = rows[0]!.id;
    await expect(t.pool.query(`update audit_log set action = 'x' where id = $1`, [id])).rejects.toThrow(/нельзя изменять/);
    await expect(t.pool.query('delete from audit_log where id = $1', [id])).rejects.toThrow(/нельзя изменять/);
    await expect(t.pool.query('truncate audit_log')).rejects.toThrow(/нельзя изменять/);
    const { rows: still } = await t.pool.query('select action from audit_log where id = $1', [id]);
    expect(still[0].action).toBe('auth.login');
  });

  it('владелец читает журнал страницами, от новых записей к старым', async () => {
    const owner = await ensureOwner(t.pool);
    const a = await loginAs(t.app, owner.login, owner.password);
    const first = await a.get('/api/audit?limit=3').expect(200);
    expect(first.body).toHaveLength(3);
    const ids = first.body.map((e: { id: string }) => Number(e.id));
    expect(ids).toEqual([...ids].sort((x, y) => y - x));
    expect(first.body[0].action).toBe('auth.login');
    expect(first.body[0].actorName).toBeTruthy();

    const next = await a.get(`/api/audit?limit=3&before=${first.body[2].id}`).expect(200);
    expect(Number(next.body[0].id)).toBeLessThan(ids[2]!);
    await a.get('/api/audit?limit=1000').expect(400);
    await a.get('/api/audit?before=1;drop').expect(400);
  });
});
