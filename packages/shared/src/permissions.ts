import type { Role } from './roles';

/**
 * Права сотрудников — таблица раздела 8 ТЗ 1.1 «Права сотрудников», строка в строку.
 * Право описывает действие; «свои» и «все» — разные права (например, clients.own и clients.all).
 *
 * Сервер проверяет права при каждом запросе. Интерфейс использует ту же таблицу
 * только чтобы не показывать недоступные разделы.
 *
 * На Шаге 2 работают: staff.manage, journal.view. Остальные права записаны сейчас,
 * чтобы таблица была полной и проверялась тестами; разделы появятся на своих шагах.
 */
export const PERMISSIONS = [
  // Клиенты: «все» / «свои»; главный менеджер подтверждает новых клиентов
  'clients.all',
  'clients.own',
  'clients.confirm',
  // Наличие без себестоимости; резчик — только при выборе рулона
  'stock.view',
  'stock.view_for_roll_pick',
  // Себестоимость, цены, скидки
  'prices.manage',
  // Заказы: «все» / «свои»
  'orders.all',
  'orders.own',
  // Согласования: решение / запрос
  'approvals.decide',
  'approvals.request',
  // Фактический вес листов: все заказы / свои
  'sheets_weight.all',
  'sheets_weight.own',
  // Платежи: кассир — наличные; бухгалтер — банк, контроль, отмена; карта — оба (Ф8-6); отмена — и владелец (Ф8-7)
  'payments.cash',
  'payments.bank',
  'payments.card',
  'payments.control',
  'payments.cancel',
  // Возврат или зачёт переплаты
  'refunds.approve',
  'refunds.request',
  'refunds.payout',
  'refunds.offset',
  // Кредитный лимит и срок оплаты клиента (Ф8-3, Ф8-4)
  'credit.manage',
  // Поступление: ввод / подтверждение факта (У-1)
  'receiving.enter',
  'receiving.confirm',
  // Резчик: взять рулон, ввести остаток (У-2)
  'cutting.work',
  // Выдача
  'issue.goods',
  // Корректировка остатка: ввод / подтверждение
  'stock_adjust.enter',
  'stock_adjust.confirm',
  // Временный уполномоченный (назначает только владелец)
  'delegation.assign',
  // Сотрудники, сброс пароля (главный менеджер — кроме владельца, В-22)
  'staff.manage',
  // Журнал, резервные копии
  'journal.view',
  'backups.manage',
  // Шаг 9 «Управление» (docs/18): настройки — владелец и ГМ (У9-17)
  'settings.manage',
  // Отчёты (У9-13): владелец и ГМ — все; бухгалтер — оплаты, долги, просрочка; менеджер — свои продажи, скидки, долги своих клиентов
  'reports.all',
  'reports.finance',
  'reports.own',
  // Напоминание WhatsApp (У9-15): ГМ и владелец — любым клиентам; менеджер — своим закреплённым
  'reminders.any',
  'reminders.own',
  // Счета (У9-24): кассир и бухгалтер смотрят и печатают; оформляют — по правам на заказ
  'invoices.view',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** Таблица раздела 8. Порядок строк — как в ТЗ. */
export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  owner: [
    'clients.all',
    'clients.confirm',
    'stock.view',
    'prices.manage',
    'orders.all',
    'approvals.decide',
    'refunds.approve',
    // docs/23, п. 5: владелец сам создаёт запрос на возврат и сам его одобряет; выплату отмечает кассир или бухгалтер.
    'refunds.request',
    'payments.cancel',
    'credit.manage',
    'receiving.enter',
    'delegation.assign',
    'staff.manage',
    'journal.view',
    'backups.manage',
    'settings.manage',
    'reports.all',
    'reminders.any',
  ],
  chief_manager: [
    'clients.all',
    'clients.confirm',
    'stock.view',
    'prices.manage',
    'orders.all',
    'approvals.decide',
    'sheets_weight.all',
    'refunds.approve',
    // Финальные доработки Этапа 1 (docs/22): ГМ создаёт запрос на возврат; свой запрос он не подтверждает.
    'refunds.request',
    'credit.manage',
    'receiving.enter',
    'stock_adjust.confirm',
    'staff.manage',
    'settings.manage',
    'reports.all',
    'reminders.any',
  ],
  manager: [
    'clients.own',
    'stock.view',
    'orders.own',
    'approvals.request',
    'sheets_weight.own',
    'refunds.request',
    'reports.own',
    'reminders.own',
  ],
  cashier: ['stock.view', 'payments.cash', 'payments.card', 'refunds.payout', 'invoices.view'],
  accountant: [
    'stock.view',
    'payments.bank',
    'payments.card',
    'payments.control',
    'payments.cancel',
    // Замечание приёмки №1 (12 ноября 2026, решение владельца): бухгалтер создаёт запрос на возврат аванса.
    'refunds.request',
    'refunds.payout',
    'refunds.offset',
    'reports.finance',
    'invoices.view',
  ],
  warehouse: ['stock.view', 'receiving.confirm', 'issue.goods', 'stock_adjust.enter'],
  cutter: ['stock.view_for_roll_pick', 'cutting.work'],
};

/** Сведения о сотруднике, от которых зависят права. */
export interface Actor {
  role: Role;
  /** Главный менеджер, уполномоченный владельцем управлять сотрудниками (В-22). */
  staffAdmin: boolean;
  /**
   * Временный заместитель заведующего складом (№22, У9-23): до этого момента у сотрудника есть права
   * склада. Сервер заполняет поле только при действующем назначении.
   */
  deputyUntil?: string | null;
}

/** Права склада, которые получает временный заместитель заведующего складом (№22, R-162). */
export const DEPUTY_PERMISSIONS: readonly Permission[] = ['stock.view', 'receiving.confirm', 'issue.goods', 'stock_adjust.enter'];

/** Действует ли сейчас назначение временным заместителем. */
export function isDeputy(actor: Actor, now = Date.now()): boolean {
  return Boolean(actor.deputyUntil) && Date.parse(actor.deputyUntil!) > now;
}

export function hasPermission(actor: Actor, permission: Permission): boolean {
  if (isDeputy(actor) && DEPUTY_PERMISSIONS.includes(permission)) return true;
  if (!ROLE_PERMISSIONS[actor.role].includes(permission)) return false;
  // В-22: сотрудников создаёт владелец или уполномоченный главный менеджер.
  if (permission === 'staff.manage' && actor.role === 'chief_manager') return actor.staffAdmin;
  return true;
}

/**
 * Можно ли этому сотруднику менять учётную запись target.
 * Владельца не меняет никто через раздел «Сотрудники» (ГМ — «кроме владельца»,
 * сам владелец — чтобы случайно не заблокировать единственный вход владельца).
 * Свою запись через этот раздел не меняют: для себя есть профиль.
 */
export function canManageStaffMember(
  actor: Actor & { id: string },
  target: { id: string; role: Role },
): boolean {
  if (!hasPermission(actor, 'staff.manage')) return false;
  if (target.id === actor.id) return false;
  return target.role !== 'owner';
}

/** Роли, которые можно назначить через раздел «Сотрудники». Владелец создаётся только при установке. */
export const ASSIGNABLE_ROLES: readonly Role[] = [
  'chief_manager',
  'manager',
  'cashier',
  'accountant',
  'warehouse',
  'cutter',
];

/**
 * Разделы программы (ТЗ 1.1, раздел 6) и права, любое из которых открывает раздел.
 * «Сотрудники» и «Журнал» — разделы экрана «Управление» (Шаг 9).
 */
export const SCREENS = {
  home: null,
  clients: ['clients.all', 'clients.own'],
  orders: ['orders.all', 'orders.own'],
  catalog: ['stock.view'],
  warehouse: ['receiving.enter', 'receiving.confirm', 'issue.goods', 'stock_adjust.enter', 'stock_adjust.confirm'],
  cutter: ['cutting.work'],
  payments: ['payments.cash', 'payments.bank', 'payments.card', 'payments.control', 'payments.cancel'],
  // Шаг 9: отчёты, долги, настройки, сотрудники, журнал, заместитель, копии (У9-13, У9-17, У9-23).
  management: ['reports.all', 'reports.finance', 'reports.own', 'settings.manage', 'staff.manage', 'journal.view', 'delegation.assign', 'backups.manage'],
  profile: null,
} as const satisfies Record<string, readonly Permission[] | null>;

export type Screen = keyof typeof SCREENS;

export function canOpenScreen(actor: Actor, screen: Screen): boolean {
  const need = SCREENS[screen];
  return need === null || need.some((p) => hasPermission(actor, p));
}
