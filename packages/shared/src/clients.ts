/**
 * Клиенты — ТЗ 1.1, раздел 3.1; ТЗ 01, раздел 3 (№26, №28, №29, №78, №85, №86, №88–91).
 * Общие для сервера и интерфейса типы, правила проверки и нормализации.
 */

/** Заявка ждёт главного менеджера (№28) → клиент в базе, или заявка отклонена. */
export const CLIENT_STATUSES = ['pending', 'active', 'rejected'] as const;
export type ClientStatus = (typeof CLIENT_STATUSES)[number];

/** Роли контактного лица (№89). */
export const CONTACT_ROLES = ['orders', 'payment', 'receiving'] as const;
export type ContactRole = (typeof CONTACT_ROLES)[number];

/** Результат разговора с неактивным клиентом (№86): три готовых причины или своя. */
export const CALL_RESULTS = ['plans_order', 'competitor', 'no_need', 'other'] as const;
export type CallResult = (typeof CALL_RESULTS)[number];

/** Пороги «без покупок» (№86). */
export const INACTIVE_DAYS = [30, 60, 90] as const;
export type InactiveDays = (typeof INACTIVE_DAYS)[number];

/** Решение по запросу на чужого клиента (№29). */
export const ACCESS_DECISIONS = ['one_time', 'transfer', 'refuse'] as const;
export type AccessDecision = (typeof ACCESS_DECISIONS)[number];

/** Доступ менеджера к чужим клиентам (№26): вся база, клиенты коллеги или один клиент. */
export const GRANT_SCOPES = ['all', 'manager', 'client'] as const;
export type GrantScope = (typeof GRANT_SCOPES)[number];

/**
 * Телефон к единому виду для поиска и проверки дублей: только цифры, с кодом страны.
 * «90 123-45-67», «+998 (90) 123 45 67» и «998901234567» — один и тот же номер.
 */
export function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 9) return `998${digits}`;
  if (digits.length === 10 && digits.startsWith('8')) return `998${digits.slice(1)}`;
  return digits;
}

export function isValidPhone(raw: string): boolean {
  const n = normalizePhone(raw);
  return n.length >= 9 && n.length <= 15;
}

/** Номер для показа: +998 90 123-45-67. Иностранные номера — как есть, с плюсом. */
export function formatPhone(normalized: string): string {
  const m = /^998(\d{2})(\d{3})(\d{2})(\d{2})$/.exec(normalized);
  return m ? `+998 ${m[1]} ${m[2]}-${m[3]}-${m[4]}` : `+${normalized}`;
}

const LEGAL_FORMS = [
  'ооо', 'оао', 'зао', 'ао', 'ип', 'чп', 'ичп', 'мчж', 'хк', 'ок', 'сп', 'фх',
  'mchj', 'mas', 'xk', 'ok', 'aj', 'qk', 'xt', 'yatt', 'ooo', 'llc', 'ltd', 'chp', 'ip', 'sp', 'fx',
];

/**
 * Название к единому виду для проверки дублей (№88): регистр, ё/е, кавычки, точки,
 * лишние пробелы и форма собственности не учитываются. «ООО "Гама-Принт"» = «Гама принт».
 */
export function normalizeName(raw: string): string {
  const words = raw
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[ʻʼ'`‘’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  const meaningful = words.filter((w) => !LEGAL_FORMS.includes(w));
  return (meaningful.length > 0 ? meaningful : words).join(' ');
}

/** ИНН (STIR): 9 цифр у организации, 14 цифр (ПИНФЛ) у физического лица. */
export function normalizeInn(raw: string): string {
  return raw.replace(/\D/g, '');
}
export function isValidInn(raw: string): boolean {
  const n = normalizeInn(raw);
  return n.length === 9 || n.length === 14;
}

// ---------- Ответы сервера ----------

export interface ManagerRef {
  id: string;
  fullName: string;
  active: boolean;
  /** Только в списке менеджеров для выбора: менеджер или главный менеджер. */
  role?: "manager" | "chief_manager";
}

/** Строка реестра клиентов. */
export interface ClientRow {
  id: string;
  name: string;
  phone: string;
  status: ClientStatus;
  manager: ManagerRef | null;
  branches: number;
  lastPurchaseAt: string | null;
  createdAt: string;
  /** Дней без покупок (с последней покупки или с подтверждения, если покупок не было). */
  daysInactive: number | null;
  lastCall: { at: string; result: CallResult; nextContactDate: string | null } | null;
  /** Почему менеджер видит чужого клиента: доступ от главного менеджера. */
  access: 'own' | 'branch' | 'grant' | 'one_time' | 'all';
}

export interface ClientContact {
  id: string;
  branchId: string | null;
  fullName: string;
  position: string | null;
  phone: string | null;
  roles: ContactRole[];
}

export interface ClientBranch {
  id: string;
  name: string;
  address: string | null;
  manager: ManagerRef | null;
}

export interface ClientDriver {
  id: string;
  fullName: string;
  phone: string | null;
  vehiclePlate: string | null;
}

export interface CallLogEntry {
  id: string;
  at: string;
  by: string | null;
  result: CallResult;
  comment: string | null;
  nextContactDate: string | null;
}

export interface AssignmentEntry {
  id: string;
  at: string;
  branchName: string | null;
  from: string | null;
  to: string | null;
  by: string | null;
  reason: string | null;
}

/** Карточка клиента. */
export interface ClientCard {
  id: string;
  name: string;
  phone: string;
  inn: string | null;
  address: string | null;
  status: ClientStatus;
  rejectReason: string | null;
  manager: ManagerRef | null;
  requestedBy: string | null;
  createdAt: string;
  lastPurchaseAt: string | null;
  daysInactive: number | null;
  version: number;
  canEdit: boolean;
  /** Можно вести контакты, водителей и разговоры (в том числе менеджеру филиала). */
  canWork: boolean;
  /** Главный менеджер или владелец: подтверждение, передача. */
  canManage: boolean;
  branches: ClientBranch[];
  contacts: ClientContact[];
  drivers: ClientDriver[];
  calls: CallLogEntry[];
  assignments: AssignmentEntry[];
  /** История заказов появится с шагом «Заказы» (№85). Сейчас всегда пусто. */
  orders: never[];
}

/** Совпадение при проверке дублей (№88). */
export interface DuplicateMatch {
  field: 'name' | 'phone' | 'inn';
  clientId: string;
  name: string;
  status: ClientStatus;
  managerName: string | null;
  /** Сотрудник может открыть карточку (свой клиент или есть доступ). */
  canOpen: boolean;
  /** По этому клиенту уже есть нерешённый запрос этого менеджера. */
  requestPending: boolean;
}

export interface AccessRequest {
  id: string;
  at: string;
  clientId: string;
  clientName: string;
  managerName: string | null;
  requestedBy: string;
  requestedById: string;
  comment: string | null;
}

export interface AccessGrant {
  id: string;
  at: string;
  manager: ManagerRef;
  scope: GrantScope;
  targetManager: ManagerRef | null;
  clientId: string | null;
  clientName: string | null;
  canEdit: boolean;
  oneTime: boolean;
  grantedBy: string | null;
}

export interface ClientsSummary {
  pendingMine: number;
  pendingToConfirm: number;
  accessRequests: number;
  inactive30: number;
}
