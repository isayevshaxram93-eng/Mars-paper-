// Шаг 9 «Управление» (docs/18, решения У9-1…У9-26).

/** Реквизиты компании для счетов и накладных (У9-1, У9-17). Пустая строка — не заполнено. */
export interface Requisites {
  name: string;
  address: string;
  inn: string;
  bank: string;
  mfo: string;
  account: string;
  phone: string;
  email: string;
}

export const EMPTY_REQUISITES: Requisites = { name: '', address: '', inn: '', bank: '', mfo: '', account: '', phone: '', email: '' };
export const REQUISITE_FIELDS = ['name', 'address', 'inn', 'bank', 'mfo', 'account', 'phone', 'email'] as const;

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
