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
    'payments.cancel',
    'credit.manage',
    'receiving.enter',
    'delegation.assign',
    'staff.manage',
    'journal.view',
    'backups.manage',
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
    'credit.manage',
    'receiving.enter',
    'stock_adjust.confirm',
    'staff.manage',
  ],
  manager: [
    'clients.own',
    'stock.view',
    'orders.own',
    'approvals.request',
    'sheets_weight.own',
    'refunds.request',
  ],
  cashier: ['stock.view', 'payments.cash', 'payments.card', 'refunds.payout'],
  accountant: [
    'stock.view',
    'payments.bank',
    'payments.card',
    'payments.control',
    'payments.cancel',
    'refunds.payout',
    'refunds.offset',
  ],
  warehouse: ['stock.view', 'receiving.confirm', 'issue.goods', 'stock_adjust.enter'],
  cutter: ['stock.view_for_roll_pick', 'cutting.work'],
};

/** Сведения о сотруднике, от которых зависят права. */
export interface Actor {
  role: Role;
  /** Главный менеджер, уполномоченный владельцем управлять сотрудниками (В-22). */
  staffAdmin: boolean;
}

export function hasPermission(actor: Actor, permission: Permission): boolean {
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
 * Готовы: «Мои дела», «Клиенты», «Каталог и цены», «Сотрудники», «Журнал» и профиль.
 */
export const SCREENS = {
  home: null,
  clients: ['clients.all', 'clients.own'],
  orders: ['orders.all', 'orders.own'],
  catalog: ['stock.view'],
  warehouse: ['receiving.enter', 'receiving.confirm', 'issue.goods', 'stock_adjust.enter', 'stock_adjust.confirm'],
  cutter: ['cutting.work'],
  payments: ['payments.cash', 'payments.bank', 'payments.card', 'payments.control', 'payments.cancel'],
  staff: ['staff.manage'],
  journal: ['journal.view'],
  profile: null,
} as const satisfies Record<string, readonly Permission[] | null>;

export type Screen = keyof typeof SCREENS;

export function canOpenScreen(actor: Actor, screen: Screen): boolean {
  const need = SCREENS[screen];
  return need === null || need.some((p) => hasPermission(actor, p));
}
