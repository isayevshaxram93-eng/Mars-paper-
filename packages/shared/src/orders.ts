import { BILLED_KG, billedWeightRaw } from './catalog';
import type { OrderMoney } from './finance';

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

/**
 * Сумма позиции «листы» (Л-1, docs/17): точный теоретический вес × 1,0075 × цена за кг.
 * Округляется один раз — до целого сума, половина вверх (Ц4-2). Промежуточные значения не округляются.
 * theoreticalRaw — из sheetsWeightRaw (единицы 10⁻⁹ кг).
 */
export function sumSheets(theoreticalRaw: bigint, pricePerKg: number): number {
  if (!Number.isSafeInteger(pricePerKg) || pricePerKg < 0) throw new Error('Цена — целое число сумов');
  return Number(divRound(billedWeightRaw(theoreticalRaw) * BigInt(pricePerKg), BILLED_KG));
}

/** Допуск веса готовых листов к весу к оплате: ±2 кг включительно (Л-5). */
export const SHEET_WEIGHT_TOLERANCE_KG = 2;
/** Порог по количеству листов по умолчанию: ±100 включительно (Л-6); меняется в настройках. */
export const DEFAULT_SHEET_COUNT_TOLERANCE = 100;
export const MAX_SHEET_COUNT_TOLERANCE = 100_000;

/**
 * Отклонение веса резчика от веса к оплате (Л-5) в десятых долях кг, точно:
 * знак «+» — листы тяжелее расчёта. В допуске, если |разница| ≤ 2 кг.
 */
export function weightDeviation(actualTenths: number, theoreticalRaw: bigint): { diffKg: string; within: boolean } {
  // 0,1 кг = 10¹² единиц веса к оплате.
  const diff = BigInt(actualTenths) * (BILLED_KG / 10n) - billedWeightRaw(theoreticalRaw);
  const abs = diff < 0n ? -diff : diff;
  const within = abs <= BigInt(SHEET_WEIGHT_TOLERANCE_KG) * BILLED_KG;
  // Показ — до 0,001 кг, половина вверх по модулю.
  const unit = BILLED_KG / 1000n;
  const g = abs / unit + ((abs % unit) * 2n >= unit ? 1n : 0n);
  const s = g.toString().padStart(4, '0');
  return { diffKg: `${diff < 0n && g > 0n ? '-' : ''}${s.slice(0, -3)}.${s.slice(-3)}`, within };
}

/** В допуске ли количество листов (Л-6): |факт − заказано| ≤ порог. */
export function sheetCountWithin(actual: number, ordered: number, tolerance: number): boolean {
  return Math.abs(actual - ordered) <= tolerance;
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

/** Проверка факта резчика (Л-5, Л-6, docs/17). */
export const FACT_STATES = ['none', 'weight_recheck', 'weight_confirm', 'count_agree', 'ok'] as const;
export type FactState = (typeof FACT_STATES)[number];

export interface FactResult {
  state: FactState;
  diffKg: string;
  billedKg: string;
}

/** Партия готовых листов на складе (Л-7). */
export interface SheetBatchView {
  id: string;
  productId: string;
  widthCm: string;
  lengthCm: string;
  number: string;
  label: string;
  size: string;
  sheets: number;
  orderNumber: string;
  cutter: string | null;
  createdAt: string;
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
  /** Факт резчика (Л-5): вес готовых листов (только сверка) и их количество. */
  actualKg: string | null;
  actualSheets: number | null;
  /** Вес к оплате (Л-1): теоретический × 1,0075 для количества к оплате, три знака. */
  billedKg: string | null;
  /** Количество листов к оплате (Л-6). */
  billedSheets: number | null;
  factState: FactState | null;
  /** Листы из готовых партий склада в позиции (Л-8): продаются целыми партиями. */
  batchSheets: number;
  batches: Array<{ id: string; number: string; sheets: number; status: string }>;
  /** Дорезка недостачи (решение 9): изготовлено до дорезки. */
  madeBefore: number;
  /** Вес к оплате для фактического количества и отклонение веса резчика от него (Л-5). */
  factBilledKg: string | null;
  deviationKg: string | null;
  weighedAt: string | null;
  weighedBy: string | null;
  /** Вес для суммы: вес к оплате листов (Л-1) или вес рулонов (Л-2). */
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
  /** Оплачено, осталось, долг, разрешена ли выдача (Ф8-1, Ф8-2). */
  money: OrderMoney;
  totalKg: string;
  createdAt: string;
  createdBy: string | null;
  cancelReason: string | null;
  version: number;
  lines: OrderLineView[];
  events: OrderEventView[];
  /** Ожидающий запрос менеджера (изменение или отмена после передачи в цех, Р-09). */
  changeRequest: { id: string; reason: string; by: string | null; at: string } | null;
  /** Запрос «Закрыть по факту» на решении главного менеджера (У9-22, У9-26). */
  closeRequest: { id: string; reason: string; by: string | null; at: string } | null;
  closedAt: string | null;
  closeReason: string | null;
  /** Накладные заказа (У9-5). */
  waybills: Array<{ id: string; number: string; status: 'draft' | 'returned' | 'issued' | 'cancelled'; createdAt: string; issuedAt: string | null }>;
  /** Позиции заказа в действующей накладной — их нельзя менять (У9-19). */
  inWaybill: string[];
  can: {
    edit: boolean;
    cancel: boolean;
    toWorkshop: boolean;
    returnFromWorkshop: boolean;
    /** Подтвердить отклонение веса или согласовать количество (Л-5, Л-6). */
    resolveFact: boolean;
    /** Продажа в долг: запросить (менеджер) и решить (главный менеджер), Ф8-2…Ф8-4. */
    requestCredit: boolean;
    decideCredit: boolean;
    requestChange: boolean;
    decide: boolean;
    issue: boolean;
    extend: boolean;
    /** Оформить накладную (У9-5, У9-21). */
    waybill: boolean;
    /** Выставить счёт (У9-2, У9-24). */
    invoice: boolean;
    /** «Закрыть по факту» (У9-22, У9-26): сразу или запросом главному менеджеру. */
    closeByFact: boolean;
    closeNeedsApproval: boolean;
    decideClose: boolean;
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
  approvals: Array<{ orderId: string; number: string; clientName: string; managerName: string | null; kind: 'price' | 'change' | 'close'; reason: string | null; total: number; at: string }>;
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
