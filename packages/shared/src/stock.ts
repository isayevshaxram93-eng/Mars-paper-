/**
 * Склад-минимум — ТЗ 1.1, разделы 3.6, 4, 5; решения С5-1…С5-4 (docs/13).
 * Вес — с точностью 0,1 кг (В-01). Внутри расчётов — целые десятые доли кг, без плавающей точки.
 */

import type { CutterOrderLine } from './orders';

export const UNIT_STATES =['pending', 'free', 'reserved', 'cutting', 'issued', 'used_up', 'not_received', 'cancelled'] as const;
export type UnitState = (typeof UNIT_STATES)[number];

/** Вес «755,5» / «755.5» / «755» → десятые доли кг (7555). Неверный ввод → null. */
export function parseKg(input: string): number | null {
  const v = input.trim().replace(/\s/g, '').replace(',', '.');
  if (!/^\d{1,8}(\.\d)?$/.test(v)) return null;
  const [i, f = '0'] = v.split('.');
  return Number(i) * 10 + Number(f);
}

/** Десятые доли кг → строка для базы «755.5». */
export function tenthsToKg(t: number): string {
  if (!Number.isSafeInteger(t)) throw new Error('Вес — целое число десятых долей');
  const sign = t < 0 ? '-' : '';
  const a = Math.abs(t);
  return `${sign}${Math.floor(a / 10)}.${a % 10}`;
}

/** Строка из базы «755.5» → десятые доли. */
export function kgToTenths(kg: string): number {
  const neg = kg.startsWith('-');
  const t = parseKg(neg ? kg.slice(1) : kg);
  if (t === null) throw new Error(`Неверный вес: ${kg}`);
  return neg ? -t : t;
}

/** Сумма весов без ошибок двоичной арифметики: 0,1 + 0,2 = 0,3. */
export function sumKg(weights: string[]): string {
  return tenthsToKg(weights.reduce((s, w) => s + kgToTenths(w), 0));
}

/** Максимальный вес одной единицы учёта — защита от лишнего нуля при вводе. */
export const UNIT_WEIGHT_MAX_TENTHS = 50_000; // 5 000,0 кг
/** Себестоимость за кг в USD, до цента (С5-2). */
export const COST_PATTERN = /^\d{1,6}([.,]\d{1,2})?$/;

/** Сроки резерва (№48, С5-4). */
export const RESERVE_DAYS = [1, 3, 7] as const;

// ---------- Ответы сервера ----------

export interface UnitChip {
  id: string;
  number: string;
  weightKg: string;
  state: UnitState;
  /** Частично использованный рулон (№101: «(остаток)»). */
  partial: boolean;
}

/** Строка «Наличия» (№45, №98): товар + формат, рулоны через «+», итоги. */
export interface StockRow {
  productId: string;
  formatId: string;
  category: 'roll_paper' | 'china_sheets' | 'laminate';
  manufacturer: string;
  type: string;
  densityGsm: number | null;
  widthCm: string;
  lengthCm: string | null;
  sheetsPerPack: number | null;
  units: UnitChip[];
  totalKg: string;
  /** Рулоны в резерве (продажа целым). */
  reservedUnitsKg: string;
  /** Резерв под листы (ТЗ 1.1, раздел 4.2). */
  reservedWeightKg: string;
  cuttingKg: string;
  /** Свободно = всего − в резерве − под листы. */
  freeKg: string;
  /** Доступно под листы = свободные + в резке − под листы. */
  availableForSheetsKg: string;
  /** Цена из каталога: за кг или за пачку. */
  basePrice: number | null;
}

export interface ReceiptUnitView {
  id: string;
  number: string;
  factoryNumber: string | null;
  declaredKg: string;
  actualKg: string | null;
  state: UnitState;
}

export interface ReceiptGroupView {
  id: string;
  productId: string;
  formatId: string;
  label: string;
  format: string;
  /** Только владелец и главный менеджер (С5-2). */
  costPerKgUsd: string | null;
  units: ReceiptUnitView[];
}

export interface ReceiptView {
  id: string;
  number: string;
  status: 'awaiting' | 'confirmed' | 'cancelled';
  note: string | null;
  createdAt: string;
  createdBy: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  unitsCount: number;
  declaredKg: string;
  actualKg: string | null;
  /** Рулоны с расхождением веса или «не поступил» (С5-3). */
  discrepancies: number;
  groups: ReceiptGroupView[];
}

export interface MovementView {
  id: string;
  at: string;
  type: 'receipt' | 'cut_take' | 'cut_return' | 'issue' | 'correction';
  deltaKg: string;
  weightAfterKg: string;
  by: string | null;
  reason: string | null;
}

export interface UnitDetails {
  id: string;
  number: string;
  label: string;
  format: string;
  factoryNumber: string | null;
  state: UnitState;
  declaredKg: string;
  initialKg: string | null;
  currentKg: string;
  costPerKgUsd: string | null;
  receiptNumber: string;
  cutter: string | null;
  movements: MovementView[];
}

export interface ReservationView {
  id: string;
  kind: 'units' | 'weight';
  label: string;
  format: string;
  weightKg: string;
  units: Array<{ id: string; number: string; weightKg: string }>;
  orderRef: string | null;
  orderId: string | null;
  note: string | null;
  status: 'active' | 'issued' | 'done' | 'cancelled';
  /** null — без срока: заказ передан в цех (З6-6). */
  expiresAt: string | null;
  expired: boolean;
  createdAt: string;
  createdBy: string | null;
}

export const CORRECTION_KINDS = ['stock', 'production'] as const;
export type CorrectionKind = (typeof CORRECTION_KINDS)[number];

export interface CorrectionView {
  id: string;
  unitId: string;
  unitNumber: string;
  label: string;
  expectedKg: string;
  currentKg: string;
  newKg: string;
  /** Разница «новый − ожидаемый», кг со знаком (Л-13). */
  diffKg: string;
  /** А — складское расхождение; Б — ошибка остатка резчика, пока заказ в работе (Л-13). */
  kind: CorrectionKind;
  /** Вид Б: заказы этой резки (их расход и суммы не пересчитываются). */
  orders: string[];
  reason: string;
  status: 'pending' | 'confirmed' | 'rejected';
  requestedAt: string;
  requestedBy: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
}

/** Экран резчика (У-2): его рулоны в работе и свободные рулоны бумаги по группам. */
export interface CutterView {
  /** Рулоны резчика в работе и заказы, для которых он их взял (З6-3). */
  mine: Array<{ id: string; number: string; label: string; format: string; weightKg: string; takenAt: string; lines: CutterOrderLine[] }>;
  /** Форматы, по которым есть заказы «Передан в цех»: свободные рулоны и эти заказы. */
  groups: Array<{ productId: string; formatId: string; label: string; format: string; units: UnitChip[]; orders: CutterOrderLine[] }>;
  /** Позиции, по которым этот резчик должен ввести вес и количество готовых листов (Л-5). */
  facts: Array<CutterOrderLine & { orderId: string; recheck: boolean; previous: { kg: string; sheets: number } | null }>;
  /**
   * Целый рулон клиента с резкой при отмене или «Закрыть по факту» (docs/27): резчик подтверждает каждый рулон —
   * «не трогал» или остаток. Листы по позиции сдаются раньше (factDone).
   */
  rollReports: Array<{
    orderId: string;
    lineId: string;
    orderNumber: string;
    clientName: string;
    sheet: string;
    stop: 'cancel' | 'close';
    factDone: boolean;
    actualSheets: number;
    actualKg: string | null;
    units: Array<{ id: string; number: string; weightKg: string }>;
  }>;
  /** Целые рулоны, проданные одному клиенту с резкой (решение 5): режется весь рулон, оплата — 100 % веса. */
  rollCuts: Array<{ orderId: string; lineId: string; orderNumber: string; urgent: boolean; clientName: string; sheet: string; units: Array<{ number: string; weightKg: string }>; stop: 'cancel' | 'close' | null }>;
}
