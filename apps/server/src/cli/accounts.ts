import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROLES, normalizeName, type Role } from '@mars/shared';
import { eq, inArray } from 'drizzle-orm';
import { generateTempPassword, hashPassword } from '../auth/password';
import { loadEnv } from '../config/env';
import { createDb, createPool } from '../db/client';
import { auditLog, users } from '../db/schema';

/**
 * Служебные команды учётных записей (запускаются на компьютере с программой, не из интерфейса).
 *
 *   npm run create-owner -- --login <логин> --name "<ФИО>"
 *     Создаёт единственного владельца с временным паролем. Пароль показывается один раз,
 *     при первом входе его нужно сменить.
 *
 *   npm run test-accounts
 *     Только для разработки: по одной тестовой учётной записи на каждую из 7 ролей
 *     (логины test.*, вымышленные имена). Пароли — в .data/test-accounts.txt (не попадает в Git).
 */

const ROOT = resolve(__dirname, '../../../..');

const TEST_ACCOUNTS: Record<Role, { login: string; fullName: string }> = {
  owner: { login: 'test.owner', fullName: 'Тестовый Владелец' },
  chief_manager: { login: 'test.chief', fullName: 'Тестовый Главный менеджер' },
  manager: { login: 'test.manager', fullName: 'Тестовый Менеджер' },
  cashier: { login: 'test.cashier', fullName: 'Тестовый Кассир' },
  accountant: { login: 'test.accountant', fullName: 'Тестовый Бухгалтер' },
  warehouse: { login: 'test.warehouse', fullName: 'Тестовый Заведующий складом' },
  cutter: { login: 'test.cutter', fullName: 'Тестовый Резчик' },
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function createOwner(): Promise<void> {
  const env = loadEnv();
  const login = arg('login')?.trim().toLowerCase();
  const fullName = arg('name')?.trim();
  if (!login || !fullName) {
    throw new Error('Укажите логин и ФИО: npm run create-owner -- --login owner --name "Фамилия Имя"');
  }
  const pool = createPool(env.DATABASE_URL, 1);
  try {
    const db = createDb(pool);
    const [existing] = await db.select({ login: users.login }).from(users).where(eq(users.role, 'owner'));
    if (existing) throw new Error(`Владелец уже есть (логин ${existing.login}). Владелец в программе один.`);
    const password = generateTempPassword();
    const passwordHash = await hashPassword(password, env.PASSWORD_SCRYPT_LOG_N);
    await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(users)
        .values({ login, fullName, role: 'owner', passwordHash, mustChangePassword: true })
        .returning({ id: users.id });
      await tx.insert(auditLog).values({
        actorId: null,
        action: 'system.owner_created',
        objectType: 'user',
        objectId: row!.id,
        newValues: { login, fullName },
      });
    });
    console.log(`\nВладелец создан.\n  Логин: ${login}\n  Временный пароль: ${password}\n`);
    console.log('Пароль показан один раз. При первом входе программа попросит придумать свой.');
  } finally {
    await pool.end();
  }
}

async function testAccounts(): Promise<void> {
  const env = loadEnv();
  if (env.NODE_ENV === 'production') throw new Error('Тестовые учётные записи на рабочем сервере запрещены.');
  const pool = createPool(env.DATABASE_URL, 1);
  try {
    const db = createDb(pool);
    const [owner] = await db.select({ login: users.login }).from(users).where(eq(users.role, 'owner'));
    if (owner && owner.login !== TEST_ACCOUNTS.owner.login) {
      throw new Error(`В базе настоящий владелец (${owner.login}). Тестовые записи сюда не добавляются.`);
    }
    const logins = Object.values(TEST_ACCOUNTS).map((a) => a.login);
    await db.transaction(async (tx) => {
      // Пересоздание: тестовые записи блокировать бессмысленно, поэтому им просто выдаются новые пароли.
      const existing = await tx.select({ login: users.login }).from(users).where(inArray(users.login, logins));
      const have = new Set(existing.map((e) => e.login));
      const lines: string[] = [
        'Тестовые учётные записи Mars Paper (только разработка, имена вымышлены).',
        `Созданы: ${new Date().toLocaleString('ru-RU')}`,
        '',
      ];
      for (const role of ROLES) {
        const acc = TEST_ACCOUNTS[role];
        const password = `${acc.login.replace('test.', '')}-${generateTempPassword()}`;
        const passwordHash = await hashPassword(password, env.PASSWORD_SCRYPT_LOG_N);
        const values = {
          fullName: acc.fullName,
          role,
          staffAdmin: role === 'chief_manager',
          passwordHash,
          mustChangePassword: false,
          status: 'active',
          failedAttempts: 0,
          lockedUntil: null,
        };
        if (have.has(acc.login)) await tx.update(users).set(values).where(eq(users.login, acc.login));
        else await tx.insert(users).values({ login: acc.login, ...values });
        lines.push(`${acc.login.padEnd(17)} ${password}`);
      }
      mkdirSync(resolve(ROOT, '.data'), { recursive: true });
      const file = resolve(ROOT, '.data', 'test-accounts.txt');
      writeFileSync(file, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
      console.log(`Тестовые учётные записи готовы (7 ролей). Логины и пароли: ${file}`);
    });
  } finally {
    await pool.end();
  }
}

/**
 * Только для разработки: вымышленные клиенты для проверки раздела «Клиенты».
 * Названия, телефоны и ИНН придуманы (телефоны в коде 99 000-…), настоящих данных нет.
 */
async function testClients(): Promise<void> {
  const env = loadEnv();
  if (env.NODE_ENV === 'production') throw new Error('Тестовые клиенты на рабочем сервере запрещены.');
  const pool = createPool(env.DATABASE_URL, 1);
  try {
    const { rows: us } = await pool.query<{ id: string; login: string }>(
      `select id, login from users where login in ('test.manager', 'test.chief')`,
    );
    const mgr = us.find((u) => u.login === 'test.manager')?.id;
    const chief = us.find((u) => u.login === 'test.chief')?.id;
    if (!mgr || !chief) throw new Error('Сначала создайте тестовые учётные записи: npm run test-accounts');
    const { rows: had } = await pool.query(`select 1 from clients where phone like '99899000%' limit 1`);
    if (had.length) {
      console.log('Тестовые клиенты уже есть.');
      return;
    }
    // Два вымышленных однофамильца с разными телефонами — проверка решения К3-3.
    const names = [
      ['Тест Принт Сервис', mgr],
      ['Пример Медиа', mgr],
      ['Демо Полиграф', mgr],
      ['Образец Упаковка', mgr],
      ['Namuna Bosmaxona', mgr],
      ['Тестов Тест Тестович', mgr],
      ['Тест Офис Снаб', chief],
      ['Demo Qogʻoz Savdo', chief],
      ['Пример Типография', chief],
      ['Тестов Тест Тестович', chief],
    ] as const;
    let i = 0;
    for (const [name, manager] of names) {
      i++;
      const phone = `99899000${String(1000 + i).slice(-4)}`;
      const { rows } = await pool.query<{ id: string }>(
        `insert into clients (name, name_norm, phone, inn, address, status, responsible_manager_id, requested_by, decided_by, decided_at)
         values ($1, $2, $3, $4, $5, 'active', $6, $7, $7, now()) returning id`,
        [name, normalizeName(name), phone, `9000000${String(10 + i)}`, 'Ташкент, тестовый адрес', manager, chief],
      );
      await pool.query(`insert into client_assignments (client_id, to_manager_id, by_id) values ($1, $2, $3)`, [rows[0]!.id, manager, chief]);
      if (i <= 3) {
        await pool.query(
          `insert into client_contacts (client_id, full_name, position, phone, roles) values ($1, 'Тестовый Контакт', 'Директор', $2, '{orders}')`,
          [rows[0]!.id, `99899100${String(1000 + i).slice(-4)}`],
        );
      }
    }
    // Заявка менеджера, которую должен рассмотреть главный менеджер.
    await pool.query(
      `insert into clients (name, name_norm, phone, status, requested_by) values ('Новый Тест Клиент', $1, '998990009999', 'pending', $2)`,
      [normalizeName('Новый Тест Клиент'), mgr],
    );
    console.log(`Добавлено вымышленных клиентов: ${names.length} и одна заявка на подтверждение.`);
  } finally {
    await pool.end();
  }
}

/**
 * Только для разработки: вымышленный каталог для проверки раздела «Каталог и цены».
 * Производители и цены придуманы (TEST-…, DEMO-…), настоящих данных нет.
 */
async function testCatalog(): Promise<void> {
  const env = loadEnv();
  if (env.NODE_ENV === 'production') throw new Error('Тестовый каталог на рабочем сервере запрещён.');
  const pool = createPool(env.DATABASE_URL, 1);
  try {
    const { rows: had } = await pool.query(`select 1 from manufacturers where name like 'DEMO-%' limit 1`);
    if (had.length) {
      console.log('Тестовый каталог уже есть.');
      return;
    }
    const { rows: chief } = await pool.query<{ id: string }>(`select id from users where login = 'test.chief'`);
    const by = chief[0]?.id ?? null;
    const ref = async (table: 'manufacturers' | 'material_types', name: string, kind?: string) => {
      const { rows } = await pool.query<{ id: string }>(
        table === 'manufacturers'
          ? `insert into manufacturers (name, name_norm, created_by) values ($1, $2, $3) returning id`
          : `insert into material_types (kind, name, name_norm, created_by) values ($4, $1, $2, $3) returning id`,
        table === 'manufacturers' ? [name, normalizeName(name), by] : [name, normalizeName(name), by, kind],
      );
      return rows[0]!.id;
    };
    const m1 = await ref('manufacturers', 'DEMO-ALFA');
    const m2 = await ref('manufacturers', 'DEMO-BETA');
    const fbb = await ref('material_types', 'FBB', 'paper');
    const kraft = await ref('material_types', 'Крафт', 'paper');
    const gloss = await ref('material_types', 'Глянцевая', 'laminate');
    const product = async (category: string, m: string, ty: string, gsm: number | null, widths: string[], price: [number, number, number | null] | null) => {
      const { rows } = await pool.query<{ id: string }>(
        `insert into products (category, manufacturer_id, type_id, density_gsm, created_by) values ($1, $2, $3, $4, $5) returning id`,
        [category, m, ty, gsm, by],
      );
      const id = rows[0]!.id;
      for (const w of widths) await pool.query(`insert into product_formats (product_id, width_cm, created_by) values ($1, $2, $3)`, [id, w, by]);
      if (price) {
        await pool.query(`insert into price_entries (product_id, base_price, max_discount, min_price, created_by) values ($1, $2, $3, $4, $5)`, [id, ...price, by]);
      }
      return id;
    };
    await product('roll_paper', m1, fbb, 230, ['62', '70', '84'], [15_000, 500, null]);
    await product('roll_paper', m1, fbb, 250, ['62', '70'], [15_400, 500, 15_000]);
    await product('roll_paper', m1, kraft, 80, ['84', '100'], [12_500, 300, null]);
    await product('roll_paper', m2, fbb, 300, ['70', '100'], [16_200, 400, null]);
    await product('roll_paper', m2, kraft, 120, ['62'], null);
    await product('laminate', m1, gloss, null, ['105'], [42_000, 1_000, null]);
    const sheets = await product('china_sheets', m2, fbb, 250, [], null);
    for (const [w, l, n, p] of [['70', '100', 100, 310_000], ['70', '100', 250, 760_000]] as const) {
      const { rows } = await pool.query<{ id: string }>(
        `insert into product_formats (product_id, width_cm, length_cm, sheets_per_pack, created_by) values ($1, $2, $3, $4, $5) returning id`,
        [sheets, w, l, n, by],
      );
      await pool.query(`insert into price_entries (product_id, format_id, base_price, max_discount, created_by) values ($1, $2, $3, 10000, $4)`, [sheets, rows[0]!.id, p, by]);
    }
    console.log('Добавлен вымышленный каталог: 7 товаров, цены, форматы.');
  } finally {
    await pool.end();
  }
}

const command = process.argv[2];
const run =
  command === 'create-owner'
    ? createOwner
    : command === 'test-accounts'
      ? testAccounts
      : command === 'test-clients'
        ? testClients
        : command === 'test-catalog'
          ? testCatalog
          : null;
if (!run) {
  console.error('Команды: create-owner, test-accounts, test-clients, test-catalog');
  process.exit(1);
}
run().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
