/**
 * Заказы — ТЗ 1.1, разделы 3.4, 4, 7; решения З6-1…З6-6 (docs/14), Ц4-1…Ц4-4 (docs/12).
 * Суммы — целые сумы (Ц4-2), вес — десятые доли кг (В-01). Все расчёты — в целых числах и BigInt.
 */

/** Позиции заказа (№51): целые рулоны (бумага и ламинация), листы на резку, пачки листов из Китая. */
export const LINE_KINDS = ['rolls', 'sheets', 'packs'] as const;
export type LineKind = (typeof LINE_KINDS)[number];

/**
 * Статусы заказа (ТЗ 1.1, раздел 3.4, Предложено). «Закрыт» появляется вместе с оплатами (Шаг 8).
 */
export const ORDER_STATUSES = ['placed', 'in_workshop', 'ready', 'partially_issued', 'issued', 'closed', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Согласование цены ниже порога (№57, Ц4-1). */
export const APPROVAL_STATES = ['none', 'pending', 'approved', 'rejected'] as const;
export type ApprovalState = (typeof APPROVAL_STATES)[number];

/** Срок резерва при оформлении (З6-1): 1, 3 или 7 дней, по умолчанию 3. */
export const ORDER_RESERVE_DAYS = [1, 3, 7] as const;
export const DEFAULT_RESERVE_DAYS = 3;

/** Ограничения ввода — защита от опечатки лишними нулями. */
export const MAX_LINES = 30;
export const MAX_SHEETS = 10_000_000;
export const MAX_UNITS_PER_LINE = 200;

// ---------- Расчёты ----------

/** Деление с округлением «половина — вверх» для неотрицательных BigInt. */
function divRound(num: bigint, den: bigint): bigint {
  const q = num / den;
  const r = num % den;
  return r * 2n >= den ? q + 1n : q;
}

/** Вес «741.520» (до трёх знаков) → тысячные доли кг. */
export function kgToThousandths(kg: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,3}))?$/.exec(kg);
  if (!m) throw new Error(`Неверный вес: ${kg}`);
  return BigInt(m[1]!) * 1000n + BigInt((m[2] ?? '').padEnd(3, '0'));
}

/** Сумма позиции по весу: вес × цена за кг, до целого сума, половина — вверх (Ц4-2, В-04). */
export function sumByWeight(kg: string, pricePerKg: number): number {
  if (!Number.isSafeInteger(pricePerKg) || pricePerKg < 0) throw new Error('Цена — целое число сумов');
  return Number(divRound(kgToThousandths(kg) * BigInt(pricePerKg), 1000n));
}

/** Сумма позиции по штукам (пачки листов из Китая, Ц4-3). */
export function sumByCount(count: number, price: number): number {
  return Number(BigInt(count) * BigInt(price));
}

/** Теоретический вес «741.520» → резерв в десятых долях кг, половина — вверх (741,5 кг). */
export function reserveTenths(theoreticalKg: string): number {
  return Number(divRound(kgToThousandths(theoreticalKg), 100n));
}

/**
 * Делит amount (целое) между долями пропорционально весам; сумма частей ровно amount.
 * Остаток от округления получают доли с наибольшей дробной частью (затем — первые по порядку).
 * Используется, когда расход рулона делится между заказами (З6-3).
 */
export function splitProportional(amount: number, weights: number[]): number[] {
  const total = weights.reduce((s, w) => s + w, 0);
  if (amount < 0 || weights.some((w) => w < 0)) throw new Error('Доли не бывают отрицательными');
  if (total === 0) return weights.map(() => 0);
  const parts = weights.map((w) => {
    const num = BigInt(amount) * BigInt(w);
    return { base: Number(num / BigInt(total)), rem: Number(num % BigInt(total)) };
  });
  let left = amount - parts.reduce((s, p) => s + p.base, 0);
  const order = parts.map((p, i) => ({ i, rem: p.rem })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  const out = parts.map((p) => p.base);
  for (const o of order) {
    if (left <= 0) break;
    if (weights[o.i]! > 0) {
      out[o.i]!++;
      left--;
    }
  }
  return out;
}

/**
 * Распределение расхода рулона между позициями, для которых резчик его взял (З6-3, З6-4).
 * needs — сколько кг (в десятых) каждой позиции ещё нужно. Если расход не больше суммы нужд,
 * он делится пропорционально нуждам; если больше — каждая позиция закрывается полностью,
 * а остальное — расход сверх резерва (отходы, вес листов больше расчёта): он уменьшает рулон,
 * но не трогает резервы других заказов.
 */
export function allocateConsumption(consumed: number, needs: number[]): { shares: number[]; extra: number } {
  const total = needs.reduce((s, n) => s + n, 0);
  if (consumed >= total) return { shares: [...needs], extra: consumed - total };
  return { shares: splitProportional(consumed, needs), extra: 0 };
}

// ---------- Ответы сервера ----------

export interface OrderLineView {
  id: string;
  position: number;
  kind: LineKind;
  productId: string;
  formatId: string;
  label: string;
  format: string;
  /** Целые рулоны и пачки: выбраны менеджером или подобраны программой (З6-5). */
  pick: 'manual' | 'auto' | null;
  units: Array<{ id: string; number: string; weightKg: string; state: string }>;
  unitCount: number | null;
  sheetWidthCm: string | null;
  sheetLengthCm: string | null;
  sheets: number | null;
  /** Теоретический вес листов, кг с тремя знаками (№1). */
  theoreticalKg: string | null;
  /** Фактический вес листов (О-2, У-3). */
  actualKg: string | null;
  weighedAt: string | null;
  weighedBy: string | null;
  /** Вес для суммы: факт, теоретический или вес рулонов. */
  weightKg: string | null;
  priceUnit: 'kg' | 'pack';
  basePrice: number;
  discount: number;
  price: number;
  floor: number;
  needsApproval: boolean;
  sum: number;
  /** Резерв позиции сейчас, кг. */
  reservedKg: string;
  /** Нехватка бумаги по позиции (З6-4), кг; null — хватает. */
  shortageKg: string | null;
  /** Рулоны, которые резчики взяли под эту позицию (З6-3). */
  cuts: Array<{ unitNumber: string; cutter: string | null; takenAt: string; returnedAt: string | null; usedKg: string | null; shareKg: string | null }>;
  state: 'open' | 'issued' | 'cancelled';
  issuedAt: string | null;
}

export interface OrderEventView {
  id: string;
  at: string;
  by: string | null;
  type: string;
  data: Record<string, unknown>;
}

export interface OrderView {
  id: string;
  number: string;
  clientId: string;
  clientName: string;
  managerId: string;
  managerName: string | null;
  status: OrderStatus;
  approval: ApprovalState;
  approvalNote: string | null;
  urgent: boolean;
  note: string | null;
  reserveDays: number;
  /** Срок резерва; null — после передачи в цех (З6-6) или когда резерва нет. */
  reserveUntil: string | null;
  reserveExpired: boolean;
  total: number;
  totalKg: string;
  createdAt: string;
  createdBy: string | null;
  cancelReason: string | null;
  version: number;
  lines: OrderLineView[];
  events: OrderEventView[];
  /** Ожидающий запрос менеджера (изменение или отмена после передачи в цех, Р-09). */
  changeRequest: { id: string; reason: string; by: string | null; at: string } | null;
  can: {
    edit: boolean;
    cancel: boolean;
    toWorkshop: boolean;
    returnFromWorkshop: boolean;
    weigh: boolean;
    requestChange: boolean;
    decide: boolean;
    issue: boolean;
    extend: boolean;
  };
}

export interface OrderRow {
  id: string;
  number: string;
  clientName: string;
  managerName: string | null;
  status: OrderStatus;
  approval: ApprovalState;
  urgent: boolean;
  total: number;
  items: string;
  createdAt: string;
  reserveUntil: string | null;
  reserveExpired: boolean;
  shortage: boolean;
}

/** «Мои дела» главного менеджера (З6-1, З6-4): согласования, просроченные резервы, нехватка. */
export interface OrdersAttention {
  approvals: Array<{ orderId: string; number: string; clientName: string; managerName: string | null; kind: 'price' | 'change'; reason: string | null; total: number; at: string }>;
  expired: Array<{ orderId: string; number: string; clientName: string; managerName: string | null; reserveUntil: string; reservedKg: string }>;
  shortages: Array<{ label: string; format: string; shortageKg: string; orders: Array<{ orderId: string; number: string; shortageKg: string }> }>;
  /** Менеджер: свои заказы с отказом в согласовании. */
  rejected: number;
}

/** Позиция «Передан в цех» для экрана резчика (З6-3). */
export interface CutterOrderLine {
  lineId: string;
  orderNumber: string;
  urgent: boolean;
  clientName: string;
  sheet: string;
  sheets: number;
  reservedKg: string;
}
