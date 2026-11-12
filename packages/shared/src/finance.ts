/**
 * Финансы — ТЗ 1.1, раздел 3.5; решения Ф8-1…Ф8-10 (docs/16). Суммы — целые сумы (Ц4-2).
 */

/** Способы оплаты (№18). Валюта не принимается, пока не утверждены валютные правила (Ц4-2). */
export const PAYMENT_METHODS = ['cash', 'bank', 'card'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** Наибольшая сумма одной операции — защита от опечатки лишними нулями (10 млрд сум). */
export const MAX_PAYMENT = 10_000_000_000;
export const MAX_CREDIT_DAYS = 365;

/**
 * Состояние оплаты заказа (ТЗ 1.1, раздел 3.4, Предложено): не оплачен; предоплата — оплачена часть
 * до выдачи; оплачен; долг — выдано больше, чем оплачено (Ф8-1).
 */
export const PAY_STATES = ['unpaid', 'prepaid', 'paid', 'debt'] as const;
export type PayState = (typeof PAY_STATES)[number];

/** Продажа в долг (Ф8-2…Ф8-4). */
export const CREDIT_STATES = ['none', 'requested', 'approved', 'rejected'] as const;
export type CreditState = (typeof CREDIT_STATES)[number];

/** Деньги по заказу — то, что видит сотрудник (раздел «Главная цель» Шага 8). */
export interface OrderMoney {
  total: number;
  paid: number;
  /** Осталось оплатить: сумма − оплачено (не меньше 0). */
  left: number;
  /** Стоимость выданного товара. */
  issuedValue: number;
  /** Долг: выдано − оплачено (Ф8-1). */
  debt: number;
  payState: PayState;
  credit: CreditState;
  creditDays: number | null;
  dueAt: string | null;
  overdue: boolean;
  /** Разрешена ли выдача оставшихся позиций сейчас (Ф8-2). */
  issueAllowed: boolean;
}

export interface ClientFinanceOrder extends OrderMoney {
  id: string;
  number: string;
  status: string;
  createdAt: string;
}

export interface PaymentView {
  id: string;
  number: string;
  clientId: string;
  clientName: string;
  amount: number;
  method: PaymentMethod;
  note: string | null;
  status: 'posted' | 'cancelled';
  receivedAt: string;
  receivedBy: string | null;
  cancelReason: string | null;
  cancelledBy: string | null;
  /** Куда пошли деньги в момент оплаты: заказы и аванс. */
  applied: Array<{ orderNumber: string; amount: number }>;
}

export interface RefundView {
  id: string;
  number: string;
  clientId: string;
  clientName: string;
  amount: number;
  reason: string;
  /**
   * Возврат аванса (замечание приёмки №1): requested — ждёт решения, аванс ещё не уменьшен;
   * approved — подтверждён, аванс уменьшен, ждёт выплаты; paid — выплачен; rejected — отклонён;
   * reversed — ошибочный возврат исправлен обратной операцией, деньги снова на счёте клиента.
   * cancelled — главный менеджер отменил свой запрос до решения (docs/23); деньги не двигались.
   */
  status: 'requested' | 'approved' | 'rejected' | 'paid' | 'reversed' | 'cancelled';
  /** Способ возврата указывается в запросе; у старых запросов может быть пустым до выплаты. */
  method: PaymentMethod | null;
  requestedAt: string;
  requestedBy: string | null;
  /** Кто создал запрос — автору не показывается «Одобрить» (запрет самоподтверждения). */
  requestedById: string | null;
  decidedBy: string | null;
  decidedById: string | null;
  /** Причина отказа или, для отменённого запроса (cancelled), причина отмены. */
  decisionNote: string | null;
  paidBy: string | null;
  paidAt: string | null;
  decidedAt: string | null;
  reversedAt: string | null;
  reversedBy: string | null;
  reverseReason: string | null;
}

/** Финансовая карточка клиента: сколько должен, сколько оплатил, аванс, лимит. */
export interface ClientFinance {
  clientId: string;
  clientName: string;
  creditLimit: number;
  creditDays: number;
  /** Использовано лимита: долг + неоплаченные заказы в долг (R-148, без двойного счёта). */
  creditUsed: number;
  debt: number;
  overdueDebt: number;
  /** Осталось оплатить по всем действующим заказам. */
  unpaid: number;
  /** Аванс: деньги клиента, не зачтённые в заказы и не ждущие возврата. */
  advance: number;
  /** Получено денег всего: проведённые оплаты (отменённые не считаются). */
  paidTotal: number;
  /** Зачтено в оплату заказов (использование аванса — не новое поступление). */
  appliedTotal: number;
  /** Подтверждено к возврату, но ещё не выплачено (замечание №8): уже вычтено из свободного аванса. */
  refundsToPayTotal: number;
  /** Фактически возвращено клиенту: только выплаченные возвраты. */
  refundedTotal: number;
  /** Ждут решения: запросы на возврат, аванс по ним ещё не уменьшен. */
  refundsPending: number;
  orders: ClientFinanceOrder[];
  payments: PaymentView[];
  refunds: RefundView[];
  can: { receive: PaymentMethod[]; setCredit: boolean; requestRefund: boolean; decideRefund: boolean; reverseRefund: boolean };
}

export interface ClientMoneyRow {
  id: string;
  name: string;
  phone: string;
  debt: number;
  unpaid: number;
  advance: number;
  overdue: boolean;
}

export interface PaymentResult {
  id: string;
  number: string;
  applied: Array<{ orderNumber: string; amount: number }>;
  advance: number;
}

export interface DayPayments {
  day: string;
  total: number;
  byMethod: Record<PaymentMethod, number>;
  items: PaymentView[];
}

export interface FinanceAttention {
  creditRequests: Array<{ orderId: string; number: string; clientName: string; left: number; creditUsed: number; creditLimit: number; overdue: boolean }>;
  refundRequests: RefundView[];
  refundsToPay: RefundView[];
  overdue: Array<{ orderId: string; number: string; clientName: string; debt: number; dueAt: string }>;
  dueSoon: Array<{ orderId: string; number: string; clientName: string; debt: number; dueAt: string }>;
  receivedToday: { count: number; total: number };
  /** Отмена оплаты вернула долг по закрытому заказу (У9-9): ГМ и ответственному менеджеру. */
  restored: Array<{ orderId: string; number: string; clientName: string; amount: number; payment: string; at: string }>;
}

/** Какими способами сотрудник принимает оплату (№19, Ф8-6). */
export function receiveMethods(perms: { cash: boolean; bank: boolean; card: boolean }): PaymentMethod[] {
  return PAYMENT_METHODS.filter((m) => perms[m]);
}
