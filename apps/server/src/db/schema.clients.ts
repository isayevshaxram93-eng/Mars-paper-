import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, check, date, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { users } from './schema';

// ======================= Клиенты (Шаг 3) =======================
// ТЗ 1.1, раздел 3.1; архитектура, раздел 5.3. Клиенты, филиалы, контакты и водители
// не удаляются: ошибочно добавленные контакты и водители скрываются (archived_at),
// чтобы будущие заказы и накладные сохраняли ссылку на них.

/**
 * Клиент (№28, №88, К3-3). Дубли запрещены в самой базе: одинаковые телефон или ИНН
 * у двух действующих клиентов или заявок сохранить нельзя — даже если два менеджера
 * нажмут «Сохранить» в одну и ту же секунду.
 */
export const clients = pgTable(
  'clients',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    nameNorm: text('name_norm').notNull(),
    phone: text('phone').notNull(),
    inn: text('inn'),
    address: text('address'),
    status: text('status').notNull().default('pending'),
    rejectReason: text('reject_reason'),
    responsibleManagerId: uuid('responsible_manager_id').references(() => users.id),
    requestedBy: uuid('requested_by').references(() => users.id),
    decidedBy: uuid('decided_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    /** Дата последней покупки — для истории заказов и повтора заказа (№85). Заполняет модуль «Заказы». */
    lastPurchaseAt: timestamp('last_purchase_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    /** Номер версии: два менеджера не перезапишут правки друг друга незаметно. */
    version: integer('version').notNull().default(1),
    /** Кредитный лимит, целые сумы (Ф8-4, К3-6): 0 — продажа в долг только с разрешения главного менеджера. */
    creditLimit: bigint('credit_limit', { mode: 'number' }).notNull().default(0),
    /** Срок оплаты долга в днях после выдачи (Ф8-3). */
    creditDays: integer('credit_days').notNull().default(0),
  },
  (t) => [
    // К3-3: одинаковые названия и ФИО допустимы — совпадение имени только предупреждение.
    index('clients_name_norm_idx').on(t.nameNorm),
    uniqueIndex('clients_phone_key').on(t.phone).where(sql`${t.status} <> 'rejected'`),
    uniqueIndex('clients_inn_key').on(t.inn).where(sql`${t.status} <> 'rejected' and ${t.inn} is not null`),
    index('clients_manager_idx').on(t.responsibleManagerId),
    check('clients_status_check', sql`${t.status} in ('pending','active','rejected')`),
    check('clients_name_check', sql`length(btrim(${t.name})) between 2 and 200 and length(${t.nameNorm}) > 0`),
    check('clients_phone_check', sql`${t.phone} ~ '^[0-9]{9,15}$'`),
    check('clients_inn_check', sql`${t.inn} is null or ${t.inn} ~ '^([0-9]{9}|[0-9]{14})$'`),
    check('clients_active_manager_check', sql`${t.status} <> 'active' or ${t.responsibleManagerId} is not null`),
    check('clients_version_check', sql`${t.version} > 0`),
  ],
);

/** Филиал (№90–91): свой адрес и, при необходимости, свой ответственный менеджер. */
export const clientBranches = pgTable(
  'client_branches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    name: text('name').notNull(),
    address: text('address'),
    /** Пусто — филиал ведёт ответственный менеджер клиента. */
    responsibleManagerId: uuid('responsible_manager_id').references(() => users.id),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('client_branches_client_idx').on(t.clientId),
    index('client_branches_manager_idx').on(t.responsibleManagerId),
    check('client_branches_name_check', sql`length(btrim(${t.name})) between 1 and 200`),
  ],
);

/** Контактное лицо (№89): должность, телефон и за что отвечает — заказы, оплата, получение. */
export const clientContacts = pgTable(
  'client_contacts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    branchId: uuid('branch_id').references(() => clientBranches.id),
    fullName: text('full_name').notNull(),
    position: text('position'),
    phone: text('phone'),
    roles: text('roles').array().notNull().default(sql`'{}'::text[]`),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('client_contacts_client_idx').on(t.clientId),
    index('client_contacts_phone_idx').on(t.phone),
    check('client_contacts_name_check', sql`length(btrim(${t.fullName})) between 1 and 200`),
    check('client_contacts_phone_check', sql`${t.phone} is null or ${t.phone} ~ '^[0-9]{9,15}$'`),
    check('client_contacts_roles_check', sql`${t.roles} <@ array['orders','payment','receiving']::text[]`),
  ],
);

/** Водитель клиента (№78): сохраняется для повторного выбора в накладной. */
export const clientDrivers = pgTable(
  'client_drivers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    fullName: text('full_name').notNull(),
    phone: text('phone'),
    vehiclePlate: text('vehicle_plate'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('client_drivers_client_idx').on(t.clientId),
    check('client_drivers_name_check', sql`length(btrim(${t.fullName})) between 1 and 200`),
    check('client_drivers_phone_check', sql`${t.phone} is null or ${t.phone} ~ '^[0-9]{9,15}$'`),
  ],
);

/** История передач клиента или филиала между менеджерами (№26). Только добавление. */
export const clientAssignments = pgTable(
  'client_assignments',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    branchId: uuid('branch_id').references(() => clientBranches.id),
    fromManagerId: uuid('from_manager_id').references(() => users.id),
    toManagerId: uuid('to_manager_id').references(() => users.id),
    byId: uuid('by_id').references(() => users.id),
    reason: text('reason'),
  },
  (t) => [index('client_assignments_client_idx').on(t.clientId)],
);

/**
 * Доступ менеджера к чужим клиентам (№26, №29): ко всей базе, к клиентам коллеги
 * или к одному клиенту. Просмотр и изменение — отдельно. Разовое разрешение (№29)
 * не меняет ответственного и будет погашено первым заказом (шаг «Заказы»).
 */
export const clientAccessGrants = pgTable(
  'client_access_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    managerId: uuid('manager_id')
      .notNull()
      .references(() => users.id),
    scope: text('scope').notNull(),
    targetManagerId: uuid('target_manager_id').references(() => users.id),
    clientId: uuid('client_id').references(() => clients.id),
    canEdit: boolean('can_edit').notNull().default(false),
    oneTime: boolean('one_time').notNull().default(false),
    grantedBy: uuid('granted_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    index('client_access_grants_manager_idx').on(t.managerId),
    check('client_access_grants_scope_check', sql`${t.scope} in ('all','manager','client')`),
    check(
      'client_access_grants_target_check',
      sql`(${t.scope} = 'all' and ${t.targetManagerId} is null and ${t.clientId} is null)
       or (${t.scope} = 'manager' and ${t.targetManagerId} is not null and ${t.clientId} is null)
       or (${t.scope} = 'client' and ${t.clientId} is not null and ${t.targetManagerId} is null)`,
    ),
    check('client_access_grants_one_time_check', sql`not ${t.oneTime} or ${t.scope} = 'client'`),
  ],
);

/** Запрос менеджера на чужого клиента (№29): разово, передать или отказать. */
export const clientAccessRequests = pgTable(
  'client_access_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    requestedBy: uuid('requested_by')
      .notNull()
      .references(() => users.id),
    comment: text('comment'),
    status: text('status').notNull().default('pending'),
    decidedBy: uuid('decided_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionComment: text('decision_comment'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Один нерешённый запрос на клиента от одного менеджера.
    uniqueIndex('client_access_requests_pending_key')
      .on(t.clientId, t.requestedBy)
      .where(sql`${t.status} = 'pending'`),
    check('client_access_requests_status_check', sql`${t.status} in ('pending','one_time','transfer','refuse')`),
  ],
);

/**
 * История разговоров с клиентом (К3-4): результат, комментарий
 * и необязательная дата следующего контакта без напоминаний (П-18, №87). Только добавление.
 */
export const clientCalls = pgTable(
  'client_calls',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    byId: uuid('by_id').references(() => users.id),
    result: text('result').notNull(),
    comment: text('comment'),
    nextContactDate: date('next_contact_date', { mode: 'string' }),
  },
  (t) => [
    index('client_calls_client_idx').on(t.clientId, t.at),
    check('client_calls_result_check', sql`${t.result} in ('plans_order','competitor','no_need','other')`),
    check('client_calls_other_check', sql`${t.result} <> 'other' or length(btrim(coalesce(${t.comment}, ''))) > 0`),
  ],
);
