import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  PASSWORD,
  agent,
  auditActions,
  clearAttempts,
  createTestApp,
  createUser,
  loginAs,
  uniqueLogin,
  type TestApp,
} from './helpers';

describe('вход в программу', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
  });

  it('верный логин и пароль: сеанс в защищённой cookie, данные сотрудника без пароля', async () => {
    const u = await createUser(t.pool, 'manager');
    const res = await agent(t.app).post('/api/auth/login').send({ login: u.login, password: PASSWORD }).expect(200);
    expect(res.body).toMatchObject({ id: u.id, login: u.login, role: 'manager', locale: 'ru', mustChangePassword: false });
    expect(JSON.stringify(res.body)).not.toMatch(/hash|scrypt/i);
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/^mp_session=[A-Za-z0-9_-]{43};/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('логин без учёта регистра и пробелов по краям', async () => {
    const u = await createUser(t.pool, 'cashier');
    await agent(t.app).post('/api/auth/login').send({ login: `  ${u.login.toUpperCase()} `, password: PASSWORD }).expect(200);
  });

  it('неверный пароль и несуществующий логин дают одинаковый ответ', async () => {
    const u = await createUser(t.pool, 'manager');
    const wrong = await agent(t.app).post('/api/auth/login').send({ login: u.login, password: 'wrong-pass-1' }).expect(401);
    const unknown = await agent(t.app).post('/api/auth/login').send({ login: 'no.such.user', password: 'x' }).expect(401);
    expect(wrong.body).toEqual(unknown.body);
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
    expect(wrong.headers['set-cookie']).toBeUndefined();
  });

  it('пароли хранятся только отпечатком scrypt, ключ сеанса — только отпечатком SHA-256', async () => {
    const u = await createUser(t.pool, 'manager');
    const res = await agent(t.app).post('/api/auth/login').send({ login: u.login, password: PASSWORD });
    const token = /mp_session=([^;]+)/.exec(String(res.headers['set-cookie']))![1]!;
    const { rows } = await t.pool.query(
      `select u.password_hash, encode(s.token_hash, 'base64') as th
         from users u join sessions s on s.user_id = u.id where u.id = $1`,
      [u.id],
    );
    expect(rows[0].password_hash).toMatch(/^scrypt\$\d+\$8\$1\$/);
    expect(rows[0].password_hash).not.toContain(PASSWORD);
    expect(rows[0].th).not.toBe(token);
    expect(rows[0].th).toHaveLength(44); // 32 байта SHA-256
  });

  it('все адреса программы, кроме входа и проверки состояния, закрыты без входа', async () => {
    const server = t.app.getHttpServer();
    await request(server).get('/api/health').expect(200);
    for (const path of ['/api/auth/me', '/api/staff', '/api/audit']) {
      const res = await request(server).get(path).expect(401);
      expect(res.body.code).toBe('UNAUTHENTICATED');
    }
  });

  it('поддельная или чужая cookie не открывает доступ', async () => {
    const server = t.app.getHttpServer();
    await request(server).get('/api/auth/me').set('Cookie', 'mp_session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA').expect(401);
    await request(server).get('/api/auth/me').set('Cookie', "mp_session=' or 1=1 --").expect(401);
  });

  it('изменяющий запрос без заголовка программы отклоняется (защита от подделки запроса)', async () => {
    const u = await createUser(t.pool, 'manager');
    const res = await request(t.app.getHttpServer()).post('/api/auth/login').send({ login: u.login, password: PASSWORD });
    expect(res.status).toBe(403);
    const a = await loginAs(t.app, u.login, PASSWORD);
    await a.post('/api/auth/logout').unset('X-Mars-Request').expect(403);
  });

  it('5 неудачных попыток подряд закрывают вход на 15 минут, даже с верным паролем', async () => {
    const u = await createUser(t.pool, 'manager');
    const a = agent(t.app);
    for (let i = 1; i <= 4; i++) {
      await a.post('/api/auth/login').send({ login: u.login, password: `bad-${i}-pass` }).expect(401);
    }
    const fifth = await a.post('/api/auth/login').send({ login: u.login, password: 'bad-5-pass' }).expect(429);
    expect(fifth.body.code).toBe('TOO_MANY_ATTEMPTS');
    expect(fifth.body.retryAfterSec).toBe(15 * 60);
    const correct = await a.post('/api/auth/login').send({ login: u.login, password: PASSWORD }).expect(429);
    expect(correct.body.retryAfterSec).toBeGreaterThan(14 * 60);
    expect(await auditActions(t.pool, u.id)).toContain('auth.locked');

    // По истечении срока вход снова открыт.
    await t.pool.query(`update users set locked_until = now() - interval '1 second' where id = $1`, [u.id]);
    await a.post('/api/auth/login').send({ login: u.login, password: PASSWORD }).expect(200);
  });

  it('успешный вход обнуляет счётчик неудачных попыток', async () => {
    const u = await createUser(t.pool, 'manager');
    const a = agent(t.app);
    for (let i = 0; i < 4; i++) await a.post('/api/auth/login').send({ login: u.login, password: 'bad-pass-x' });
    await a.post('/api/auth/login').send({ login: u.login, password: PASSWORD }).expect(200);
    for (let i = 0; i < 4; i++) {
      await a.post('/api/auth/login').send({ login: u.login, password: 'bad-pass-x' }).expect(401);
    }
  });

  it('много неудач с одного адреса закрывают вход с него для всех логинов', async () => {
    const u = await createUser(t.pool, 'manager');
    const a = agent(t.app);
    for (let i = 0; i < 12; i++) {
      await a.post('/api/auth/login').send({ login: uniqueLogin('guess'), password: 'guess-pass' }).expect(401);
    }
    const res = await a.post('/api/auth/login').send({ login: u.login, password: PASSWORD }).expect(429);
    expect(res.body.code).toBe('TOO_MANY_ATTEMPTS');
  });

  it('заблокированный сотрудник не входит; о блокировке узнаёт только знающий пароль', async () => {
    const u = await createUser(t.pool, 'cashier', { status: 'blocked' });
    const wrong = await agent(t.app).post('/api/auth/login').send({ login: u.login, password: 'bad-pass-1' }).expect(401);
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
    const right = await agent(t.app).post('/api/auth/login').send({ login: u.login, password: PASSWORD }).expect(403);
    expect(right.body.code).toBe('ACCOUNT_BLOCKED');
  });

  it('с временным паролем доступна только его смена', async () => {
    const u = await createUser(t.pool, 'warehouse', { mustChange: true });
    const a = await loginAs(t.app, u.login, PASSWORD);
    const me = await a.get('/api/auth/me').expect(200);
    expect(me.body.mustChangePassword).toBe(true);
    await a.put('/api/auth/locale').send({ locale: 'uz-Latn' }).expect(200);
    const blocked = await a.post('/api/auth/sessions/revoke-others').expect(403);
    expect(blocked.body.code).toBe('PASSWORD_CHANGE_REQUIRED');

    // Слабые пароли не принимаются
    for (const weak of ['short1', '12345678', `${u.login}99`, 'aaaaaaaaaa']) {
      const r = await a.post('/api/auth/password').send({ currentPassword: PASSWORD, newPassword: weak }).expect(400);
      expect(r.body.code).toBe('WEAK_PASSWORD');
    }
    await a.post('/api/auth/password').send({ currentPassword: PASSWORD, newPassword: PASSWORD }).expect(400);
    const bad = await a.post('/api/auth/password').send({ currentPassword: 'not-current', newPassword: 'New-pass-2026' }).expect(403);
    expect(bad.body.code).toBe('CONFIRM_FAILED');

    const ok = await a.post('/api/auth/password').send({ currentPassword: PASSWORD, newPassword: 'New-pass-2026' }).expect(200);
    expect(ok.body.mustChangePassword).toBe(false);
    await a.post('/api/auth/sessions/revoke-others').expect(200);
    await agent(t.app).post('/api/auth/login').send({ login: u.login, password: 'New-pass-2026' }).expect(200);
    await agent(t.app).post('/api/auth/login').send({ login: u.login, password: PASSWORD }).expect(401);
    expect(await auditActions(t.pool, u.id)).toContain('auth.password_changed');
  });

  it('смена пароля завершает сеансы на других устройствах', async () => {
    const u = await createUser(t.pool, 'manager');
    const phone = await loginAs(t.app, u.login, PASSWORD);
    const pc = await loginAs(t.app, u.login, PASSWORD);
    await pc.post('/api/auth/password').send({ currentPassword: PASSWORD, newPassword: 'Other-pass-2026' }).expect(200);
    await pc.get('/api/auth/me').expect(200);
    await phone.get('/api/auth/me').expect(401);
  });

  it('«Выйти на других устройствах» оставляет только текущий сеанс', async () => {
    const u = await createUser(t.pool, 'manager');
    const lost = await loginAs(t.app, u.login, PASSWORD);
    const current = await loginAs(t.app, u.login, PASSWORD);
    const res = await current.post('/api/auth/sessions/revoke-others').expect(200);
    expect(res.body.ended).toBe(1);
    await lost.get('/api/auth/me').expect(401);
    await current.get('/api/auth/me').expect(200);
  });

  it('выход завершает сеанс: та же cookie больше не действует', async () => {
    const u = await createUser(t.pool, 'manager');
    const res = await agent(t.app).post('/api/auth/login').send({ login: u.login, password: PASSWORD });
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    const server = t.app.getHttpServer();
    await request(server).get('/api/auth/me').set('Cookie', cookie).expect(200);
    await request(server).post('/api/auth/logout').set('Cookie', cookie).set('X-Mars-Request', '1').expect(204);
    await request(server).get('/api/auth/me').set('Cookie', cookie).expect(401);
  });

  it('сеанс заканчивается после 12 часов без работы и не позже 7 дней', async () => {
    const u = await createUser(t.pool, 'manager');
    const idle = await loginAs(t.app, u.login, PASSWORD);
    await t.pool.query(`update sessions set last_seen_at = now() - interval '13 hours' where user_id = $1`, [u.id]);
    await idle.get('/api/auth/me').expect(401);

    const old = await loginAs(t.app, u.login, PASSWORD);
    await t.pool.query(`update sessions set expires_at = now() - interval '1 second' where user_id = $1`, [u.id]);
    await old.get('/api/auth/me').expect(401);
  });

  it('язык сохраняется в профиле и действует при следующем входе (К-4)', async () => {
    const u = await createUser(t.pool, 'cutter');
    const a = await loginAs(t.app, u.login, PASSWORD);
    const res = await a.put('/api/auth/locale').send({ locale: 'uz-Latn' }).expect(200);
    expect(res.body.locale).toBe('uz-Latn');
    await a.put('/api/auth/locale').send({ locale: 'uz-Cyrl' }).expect(400);
    const again = await agent(t.app).post('/api/auth/login').send({ login: u.login, password: PASSWORD }).expect(200);
    expect(again.body.locale).toBe('uz-Latn');
  });

  it('вход и выход записываются в журнал, пароль в журнал не попадает', async () => {
    const u = await createUser(t.pool, 'accountant');
    const a = await loginAs(t.app, u.login, PASSWORD);
    await a.post('/api/auth/logout').expect(204);
    await agent(t.app).post('/api/auth/login').send({ login: u.login, password: 'Secret-wrong-77' });
    const { rows } = await t.pool.query(`select action, row_to_json(a)::text as j from audit_log a where object_id = $1 or actor_id::text = $1`, [u.id]);
    const actions = rows.map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['auth.login', 'auth.logout', 'auth.login_failed']));
    expect(rows.map((r) => r.j).join()).not.toMatch(/Secret-wrong-77|Staff-test-pass/);
  });
});
