// Шаг 9 «Управление» (docs/18, решения У9-1…У9-26).

/** Реквизиты компании для счетов и накладных (У9-1, У9-17). Пустая строка — не заполнено. */
export interface Requisites {
  name: string;
  address: string;
  inn: string;
  bank: string;
  mfo: string;
  account: string;
  /** Дополнительные реквизиты (docs/23, п. 2): регистрационный код плательщика НДС — если компания плательщик НДС. */
  vatCode: string;
  /** ОКЭД — код вида экономической деятельности. */
  oked: string;
  /** ФИО руководителя и бухгалтера — печатаются в подписях счёта. */
  director: string;
  accountant: string;
  phone: string;
  email: string;
}

export const EMPTY_REQUISITES: Requisites = {
  name: '',
  address: '',
  inn: '',
  bank: '',
  mfo: '',
  account: '',
  vatCode: '',
  oked: '',
  director: '',
  accountant: '',
  phone: '',
  email: '',
};
export const REQUISITE_FIELDS = ['name', 'address', 'inn', 'bank', 'mfo', 'account', 'vatCode', 'oked', 'director', 'accountant', 'phone', 'email'] as const;
export type RequisiteField = (typeof REQUISITE_FIELDS)[number];

/**
 * Обязательные реквизиты поставщика для счёта и накладной (финальные доработки Этапа 1, п. 5; docs/22):
 * название, адрес, ИНН, банк, МФО банка и расчётный счёт. Телефон и эл. почта — по желанию.
 * Без обязательных реквизитов документ не печатается (проверяет сервер).
 */
export const REQUIRED_REQUISITES: readonly RequisiteField[] = ['name', 'address', 'inn', 'bank', 'mfo', 'account'];

/** Какие обязательные реквизиты не заполнены (пустой список — можно печатать). */
export function missingRequisites(r: Partial<Requisites> | null | undefined): RequisiteField[] {
  return REQUIRED_REQUISITES.filter((f) => !(r?.[f] ?? '').trim());
}

/** Цифровые реквизиты: пробелы при вводе убираются (счёт часто пишут группами по 4 цифры). */
export const DIGIT_REQUISITES = ['inn', 'mfo', 'account', 'vatCode'] as const;
export function normalizeRequisite(field: RequisiteField, value: string): string {
  return (DIGIT_REQUISITES as readonly string[]).includes(field) ? value.replace(/\s+/g, '') : value.trim();
}

/**
 * Формат реквизитов Узбекистана (docs/23, п. 3). Пустое поле — «не заполнено», не ошибка формата.
 * ИНН (СТИР) юридического лица — 9 цифр; законное исключение — индивидуальный предприниматель,
 * у которого вместо ИНН может указываться ПИНФЛ (14 цифр). МФО банка — 5 цифр. Расчётный счёт — 20 цифр.
 * Код НДС и ОКЭД строгой длины по заданию не требуют: проверяется только, что это цифры (в ОКЭД допускается точка),
 * чтобы не заблокировать законное значение.
 */
export const REQUISITE_FORMATS: Partial<Record<RequisiteField, RegExp>> = {
  inn: /^(\d{9}|\d{14})$/,
  mfo: /^\d{5}$/,
  account: /^\d{20}$/,
  vatCode: /^\d{1,20}$/,
  oked: /^\d[\d.]{0,9}$/,
};

/** Заполненные реквизиты в неверном формате (пустой список — можно сохранять). */
export function invalidRequisites(r: Partial<Requisites> | null | undefined): RequisiteField[] {
  return (Object.keys(REQUISITE_FORMATS) as RequisiteField[]).filter((f) => {
    const v = normalizeRequisite(f, r?.[f] ?? '');
    return v !== '' && !REQUISITE_FORMATS[f]!.test(v);
  });
}

/** Шаблоны напоминаний WhatsApp (У9-16): подстановки в фигурных скобках. */
export interface ReminderTemplates {
  ru: string;
  uz: string;
}
export const REMINDER_PLACEHOLDERS = ['{client}', '{debt}', '{orders}', '{due}', '{company}', '{phone}'] as const;

/** Пять настроек (У9-17). Меняют владелец и главный менеджер; действуют на будущие операции. */
export interface AppSettingsView {
  company: Requisites;
  sheetCountTolerance: number;
  reminderTemplates: ReminderTemplates;
  reserveDaysDefault: 1 | 3 | 7;
  paymentReminderDays: number;
  updatedAt: Record<string, { at: string; by: string | null }>;
}

/** То, что нужно всем сотрудникам для работы (срок резерва по умолчанию в форме заказа). */
export interface PublicSettings {
  reserveDaysDefault: 1 | 3 | 7;
}

export const DEFAULT_PAYMENT_REMINDER_DAYS = 3;
/** Начальный текст шаблона; меняют владелец и ГМ в настройках. Узбекские слова — с U+02BB (DESIGN.md). */
export const DEFAULT_REMINDER_TEMPLATES: ReminderTemplates = {
  ru: 'Здравствуйте, {client}! Напоминаем об оплате {debt} сум по заказам {orders}, срок оплаты {due}. С уважением, {company}, {phone}.',
  uz: 'Assalomu alaykum, {client}! {orders} buyurtmalar boʻyicha {debt} soʻm toʻlovni eslatamiz, toʻlov muddati {due}. Hurmat bilan, {company}, {phone}.',
};

/** Временный заместитель заведующего складом (№22, У9-23, У9-25). */
export interface DelegationView {
  id: string;
  userId: string;
  userName: string;
  userRole: string;
  startsAt: string;
  endsAt: string;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  revokeReason: string | null;
  state: 'planned' | 'active' | 'ended' | 'revoked';
}

// ---------- Накладные (У9-5…У9-7, У9-18…У9-21) ----------

export type WaybillStatus = 'draft' | 'returned' | 'issued' | 'cancelled';
export const RETURN_KINDS = ['no_goods', 'damaged', 'wrong_goods', 'other'] as const;
export type ReturnKind = (typeof RETURN_KINDS)[number];

export interface WaybillLineView {
  lineId: string;
  orderId: string;
  orderNumber: string;
  position: number;
  label: string;
  format: string;
  units: Array<{ number: string; weightKg: string }>;
  weightKg: string | null;
  sheets: number | null;
  packs: number | null;
  priceUnit: string;
  price: number;
  sum: number;
}

export interface WaybillDriver {
  name: string;
  phone: string;
  plate: string;
}

export interface WaybillCorrectionView {
  id: string;
  number: string;
  status: 'pending' | 'approved' | 'rejected';
  oldValues: WaybillDriver & { note: string | null };
  newValues: WaybillDriver & { note: string | null };
  reason: string;
  createdBy: string | null;
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
}

export interface WaybillView {
  id: string;
  /** Не заполненные обязательные реквизиты в снимке документа: пока список не пуст, печать запрещена. */
  missingRequisites: RequisiteField[];
  number: string;
  status: WaybillStatus;
  clientId: string;
  clientName: string;
  /** Данные водителя с учётом подтверждённых корректировок (У9-7). */
  driver: WaybillDriver;
  /** Как напечатано в исходной накладной. */
  originalDriver: WaybillDriver;
  note: string | null;
  createdAt: string;
  createdBy: string | null;
  createdById: string;
  issuedAt: string | null;
  issuedBy: string | null;
  signedCopy: boolean;
  returnedKind: ReturnKind | null;
  returnedNote: string | null;
  returnedBy: string | null;
  returnedAt: string | null;
  cancelReason: string | null;
  cancelledBy: string | null;
  cancelledAt: string | null;
  /** Последняя неудачная попытка «Выдано»: какие заказы и почему (У9-18). */
  blocked: { at: string; orders: Array<{ orderNumber: string; notPaid: number }> } | null;
  orders: Array<{ id: string; number: string; managerName: string | null }>;
  lines: WaybillLineView[];
  total: number;
  totalKg: string;
  corrections: WaybillCorrectionView[];
  can: {
    issue: boolean;
    giveBack: boolean;
    cancel: boolean;
    correct: boolean;
    decideCorrection: boolean;
  };
}

export interface WaybillRow {
  id: string;
  number: string;
  status: WaybillStatus;
  clientName: string;
  orders: string[];
  createdAt: string;
  createdBy: string | null;
  issuedAt: string | null;
  driverName: string;
  driverPlate: string;
  totalKg: string;
  lines: number;
  returnedKind: ReturnKind | null;
  blocked: boolean;
}

export interface WaybillCreated {
  id: string;
  number: string;
  /** Предупреждение при оформлении (У9-5): по этим заказам сейчас выдача была бы запрещена. */
  warnings: Array<{ orderNumber: string; notPaid: number }>;
}

/** «Мои дела» по накладным и закрытию заказов (У9-19, У9-20, У9-22). */
export interface DocsAttention {
  returned: Array<{ id: string; number: string; clientName: string; kind: ReturnKind; note: string | null; at: string }>;
  blocked: Array<{ id: string; number: string; clientName: string; orders: Array<{ orderNumber: string; notPaid: number }>; at: string }>;
  corrections: Array<{ id: string; waybillId: string; number: string; clientName: string; reason: string; at: string }>;
  toIssue: number;
}

// ---------- Счета на оплату (У9-2…У9-4, У9-24) ----------

export interface InvoiceLine {
  /** Производитель и вид (марки не переводятся). */
  name: string;
  densityGsm: number | null;
  /** «62» или «70×100»; лист на резку — «62×100». */
  format: string;
  sheet: string | null;
  qty: number;
  qtyUnit: 'sheets' | 'packs' | 'rolls';
  weightKg: string | null;
  priceUnit: string;
  price: number;
  sum: number;
}

export interface InvoiceContent {
  orders: Array<{ id: string; number: string; cancelled: boolean; total: number; lines: InvoiceLine[] }>;
  total: number;
}

export interface InvoiceView {
  id: string;
  /** Не заполненные обязательные реквизиты в снимке документа: пока список не пуст, печать запрещена. */
  missingRequisites: RequisiteField[];
  number: string;
  status: 'active' | 'cancelled';
  clientId: string;
  clientName: string;
  version: number;
  createdAt: string;
  createdBy: string | null;
  cancelReason: string | null;
  cancelledBy: string | null;
  cancelledAt: string | null;
  content: InvoiceContent;
  /** Деньги по каждому заказу сейчас: оплачено и остаток к оплате (У9-24). */
  money: Array<{ orderId: string; number: string; total: number; paid: number; left: number }>;
  left: number;
  versions: Array<{ version: number; createdAt: string; reason: string; total: number }>;
  can: { cancel: boolean };
}

export interface InvoiceRow {
  id: string;
  number: string;
  status: 'active' | 'cancelled';
  clientName: string;
  orders: string[];
  total: number;
  version: number;
  createdAt: string;
}

export interface InvoiceCreated {
  id: string;
  number: string;
}

/** Отмена оплаты: какие заказы получат долг или «осталось оплатить» (У9-9). */
export interface CancelPreview {
  number: string;
  amount: number;
  orders: Array<{ orderId: string; number: string; status: string; closed: boolean; before: number; after: number }>;
  advanceBefore: number;
  advanceAfter: number;
}

// ---------- Отчёты (У9-10…У9-13, У9-27) ----------

export const REPORT_KINDS = ['sales', 'payments', 'debts', 'discounts', 'shipments', 'stock', 'overdue'] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];
export type ColType = 'text' | 'sum' | 'kg' | 'int' | 'date' | 'datetime';

export interface ReportColumn {
  key: string;
  label: string;
  type: ColType;
}

/** Таблица отчёта: одна и та же для экрана, Excel и PDF — цифры совпадают до сума (У9-12). */
export interface ReportSection {
  key: string;
  title: string;
  columns: ReportColumn[];
  rows: Array<Record<string, string | number | null | undefined>>;
  total: Record<string, string | number | null | undefined> | null;
  /** Строка группы раскрывается фильтром (например, менеджером) — до операций (У9-10). */
  drill?: { param: 'managerId' | 'clientId' | 'category' | 'method' | 'bucket'; key: string };
}

export interface ReportFilters {
  from: string;
  to: string;
  managerId?: string;
  clientId?: string;
  category?: string;
  method?: string;
  bucket?: string;
  overdueOnly?: boolean;
}

export interface ReportView {
  kind: ReportKind;
  title: string;
  /** Подпись периода или даты отчёта. */
  period: string;
  generatedAt: string;
  filters: ReportFilters;
  summary: Array<{ label: string; value: number | string; type: ColType }>;
  sections: ReportSection[];
  options: { managers: Array<{ id: string; name: string }> };
}

/** Строка списка должников (У9-5 плана, У9-10). */
export interface DebtorRow {
  clientId: string;
  clientName: string;
  managerId: string | null;
  managerName: string | null;
  debt: number;
  overdue: number;
  nearestDue: string | null;
  overdueDays: number;
  limit: number;
  used: number;
  buckets: { d30: number; d60: number; d60plus: number };
  canRemind: boolean;
}

// ---------- Напоминание WhatsApp (У9-14…У9-16) ----------

export interface ReminderDraft {
  clientId: string;
  clientName: string;
  phones: Array<{ contactId: string | null; label: string; phone: string; payment: boolean }>;
  defaultContactId: string | null;
  debt: number;
  orders: string[];
  due: string | null;
  texts: { ru: string; uz: string };
}

export interface ReminderView {
  id: number;
  at: string;
  by: string | null;
  phone: string;
  locale: string;
  text: string;
  debt: number;
  status: 'opened';
}

// ---------- Резервные копии (№40, У9-23) ----------

export interface BackupView {
  id: string;
  kind: 'auto' | 'manual';
  status: 'running' | 'ok' | 'failed';
  startedAt: string;
  finishedAt: string | null;
  by: string | null;
  file: string | null;
  bytes: number | null;
  sha256: string | null;
  error: string | null;
  mirrorStatus: 'none' | 'ok' | 'failed';
  mirrorPath: string | null;
  mirrorError: string | null;
  verifyStatus: 'none' | 'running' | 'ok' | 'failed';
  verifiedAt: string | null;
  verifyError: string | null;
}

export interface BackupsOverview {
  items: BackupView[];
  dir: string;
  everyHours: number;
  nextAt: string | null;
  /** Вторая копия на другом диске или сервере (папка, в т. ч. сетевая \сервер\папка). */
  mirrorDir: string;
  /** Сколько последних копий хранить; 0 — хранить все (правило не задано). */
  keep: number;
  updatedBy: string | null;
}
