/**
 * Каталог и цены — ТЗ 1.1, раздел 3.3; ТЗ 01, разделы 6 и 15; решения Ц4-1…Ц4-4 (docs/12).
 * Все денежные и весовые расчёты — в целых числах и BigInt, без двоичной плавающей точки.
 */

/** Категории товаров (№9–12). */
export const CATEGORIES = ['roll_paper', 'china_sheets', 'laminate'] as const;
export type Category = (typeof CATEGORIES)[number];

/** Вид — бумага (для рулонов и листов) или ламинация. */
export type TypeKind = 'paper' | 'laminate';
export function typeKindOf(category: Category): TypeKind {
  return category === 'laminate' ? 'laminate' : 'paper';
}

/**
 * Единица цены и продажи. Рулоны и ламинация — за кг, целыми рулонами (О-4, №12).
 * Листы из Китая — за пачку (Ц4-3).
 */
export type PriceUnit = 'kg' | 'pack';
export function priceUnitOf(category: Category): PriceUnit {
  return category === 'china_sheets' ? 'pack' : 'kg';
}
/** Цена листов из Китая — на формат пачки; у рулонов и ламинации — на товар, ширина не влияет (№15, Ц4-4). */
export function priceOnFormat(category: Category): boolean {
  return category === 'china_sheets';
}
/** У ламинации плотность не задаётся (Ц4-4). */
export function hasDensity(category: Category): boolean {
  return category !== 'laminate';
}

// ---------- Ограничения ввода ----------

export const DENSITY_MIN = 10;
export const DENSITY_MAX = 2000;
/** Ширина рулона и размеры листа — в см с точностью 0,1. */
export const SIZE_PATTERN = /^\d{1,4}(\.\d)?$/;
export const SIZE_MIN = 1;
export const SIZE_MAX = 1000;
/** Цены на Этапе 1 — целые суммы (Ц4-2). Верхняя граница — защита от опечатки лишними нулями. */
export const PRICE_MAX = 1_000_000_000;

// ---------- Цены и скидки ----------

export interface PriceTerms {
  /** Основная цена, сум за единицу (кг или пачку). */
  basePrice: number;
  /** Максимальная скидка, сум за единицу. 0 — скидка на этот товар не разрешена (№14). */
  maxDiscount: number;
  /** Минимальная цена, сум за единицу; null — не задана (П-10). */
  minPrice: number | null;
  /** Минимальный объём для скидки (кг или пачек); null — без условия (П-09). */
  minQtyForDiscount: string | null;
}

/** Проблема в условиях цены — код для понятного сообщения. */
export type PriceTermsProblem =
  | 'base_not_positive'
  | 'not_whole'
  | 'too_large'
  | 'discount_negative'
  | 'discount_not_below_base'
  | 'min_not_positive'
  | 'min_above_base'
  | 'min_qty_invalid';

const isWhole = (n: number) => Number.isSafeInteger(n);

/** Проверка условий цены: целые суммы, без отрицательных значений, скидка меньше цены, минимум не выше цены. */
export function priceTermsProblem(t: PriceTerms): PriceTermsProblem | null {
  if (![t.basePrice, t.maxDiscount].every(isWhole) || (t.minPrice !== null && !isWhole(t.minPrice))) return 'not_whole';
  if (t.basePrice <= 0) return 'base_not_positive';
  if (t.basePrice > PRICE_MAX) return 'too_large';
  if (t.maxDiscount < 0) return 'discount_negative';
  if (t.maxDiscount >= t.basePrice) return 'discount_not_below_base';
  if (t.minPrice !== null && t.minPrice <= 0) return 'min_not_positive';
  if (t.minPrice !== null && t.minPrice > t.basePrice) return 'min_above_base';
  if (t.minQtyForDiscount !== null && !/^\d{1,9}(\.\d)?$/.test(t.minQtyForDiscount)) return 'min_qty_invalid';
  return null;
}

/**
 * Нижняя граница цены, по которой менеджер продаёт без запроса (Ц4-1):
 * большее из «основная − максимальная скидка» и «минимальная цена».
 */
export function managerFloor(t: Pick<PriceTerms, 'basePrice' | 'maxDiscount' | 'minPrice'>): number {
  const byDiscount = t.basePrice - t.maxDiscount;
  return t.minPrice === null ? byDiscount : Math.max(byDiscount, t.minPrice);
}

export type DiscountIssue = 'over_max_discount' | 'below_min_price' | 'below_min_qty';

export interface DiscountCheck {
  /** Цена за единицу после скидки. */
  finalPrice: number;
  floor: number;
  /** true — продажа только по запросу главному менеджеру (№57). */
  needsApproval: boolean;
  issues: DiscountIssue[];
}

/**
 * Проверка скидки в позиции заказа (№93, №57, П-09, Ц4-1). Скидка — в сумах за единицу.
 * Расчёт для будущего шага «Заказы»; здесь — чтобы правила были в одном месте и проверены тестами.
 */
export function checkDiscount(t: PriceTerms, discount: number, qty: string): DiscountCheck {
  if (!isWhole(discount) || discount < 0) throw new Error('Скидка — целое неотрицательное число сумов');
  if (discount >= t.basePrice) throw new Error('Скидка должна быть меньше цены');
  const finalPrice = t.basePrice - discount;
  const floor = managerFloor(t);
  const issues: DiscountIssue[] = [];
  if (discount > t.maxDiscount) issues.push('over_max_discount');
  if (t.minPrice !== null && finalPrice < t.minPrice) issues.push('below_min_price');
  if (discount > 0 && t.minQtyForDiscount !== null && compareDecimal(qty, t.minQtyForDiscount) < 0) {
    issues.push('below_min_qty');
  }
  return { finalPrice, floor, needsApproval: issues.length > 0, issues };
}

// ---------- Массовое изменение (№147) ----------

/** Процент изменения: от −90 до +1000, до двух знаков после запятой. */
export const PERCENT_PATTERN = /^[+-]?\d{1,4}(\.\d{1,2})?$/;

/**
 * Новая цена при изменении на percent процентов, округление до целого сума (Ц4-2),
 * половина — вверх по модулю. Точная арифметика: 15 000 × (1 + 3,33 %) = 15 499,5 → 15 500.
 */
export function applyPercent(price: number, percent: string): number {
  if (!PERCENT_PATTERN.test(percent)) throw new Error('Неверный процент');
  const [int, frac = ''] = percent.replace('+', '').split('.');
  const hundredths = BigInt(int!) * 100n + BigInt((frac + '00').slice(0, 2)) * (int!.startsWith('-') ? -1n : 1n);
  const num = BigInt(price) * (10000n + hundredths);
  const q = num / 10000n;
  const r = num % 10000n;
  const rounded = r * 2n >= 10000n ? q + 1n : r * 2n <= -10000n ? q - 1n : q;
  return Number(rounded);
}

// ---------- Вес листов (для шага «Заказы») ----------

/** Число с точностью до 0,1 → десятые доли (BigInt). */
function tenths(v: string): bigint {
  if (!/^\d+(\.\d)?$/.test(v)) throw new Error(`Неверное число: ${v}`);
  const [i, f = '0'] = v.split('.');
  return BigInt(i!) * 10n + BigInt(f);
}

/** Сравнение неотрицательных десятичных строк с точностью до 0,1. */
export function compareDecimal(a: string, b: string): number {
  const x = tenths(a);
  const y = tenths(b);
  return x === y ? 0 : x < y ? -1 : 1;
}

/**
 * Теоретический вес листов (№1–2, ТЗ 01, раздел 11.1):
 * ширина (м) × длина (м) × плотность (г/м²) ÷ 1000 × количество листов.
 * Вес одного листа не округляется. Результат — точная строка с 3 знаками (кг), округление половина вверх.
 * Пример: 62 × 104 см, 230 г/м², 5 000 листов = 741,520 кг.
 */
export function sheetsWeightKg(widthCm: string, lengthCm: string, gsm: number, sheets: number): string {
  if (!Number.isSafeInteger(gsm) || gsm <= 0 || !Number.isSafeInteger(sheets) || sheets <= 0) {
    throw new Error('Плотность и количество листов — целые положительные числа');
  }
  // Размеры в десятых долях см (w, l): метры = w / 1000. Тогда
  // кг = (w/1000)·(l/1000)·gsm/1000·n = w·l·gsm·n / 10^9, а граммы = w·l·gsm·n / 10^6.
  const num = tenths(widthCm) * tenths(lengthCm) * BigInt(gsm) * BigInt(sheets);
  const whole = num / 1_000_000n;
  const rem = num % 1_000_000n;
  const g = rem * 2n >= 1_000_000n ? whole + 1n : whole;
  const s = g.toString().padStart(4, '0');
  return `${s.slice(0, -3)}.${s.slice(-3)}`;
}

/**
 * Точный теоретический вес листов в единицах 10⁻⁹ кг (Л-1, docs/17), без округления:
 * w·l (десятые см) · г/м² · n. Пример: 620·1040·230·5000 = 741 520 000 000 → 741,52 кг.
 */
export function sheetsWeightRaw(widthCm: string, lengthCm: string, gsm: number, sheets: number): bigint {
  if (!Number.isSafeInteger(gsm) || gsm <= 0 || !Number.isSafeInteger(sheets) || sheets < 0) {
    throw new Error('Плотность и количество листов — целые числа');
  }
  return tenths(widthCm) * tenths(lengthCm) * BigInt(gsm) * BigInt(sheets);
}

/** Единица точного теоретического веса: 1 кг = 10⁹ (sheetsWeightRaw). */
export const RAW_KG = 1_000_000_000n;

/**
 * Вес листов к оплате (ВР-2, ВР-3, docs/20): точный теоретический вес, округлённый один раз до
 * **целого кг** — 0,5 кг и больше вверх. Поправки +0,75 % нет (ВР-1). 427,8 → 428; 427,5 → 428; 427,2 → 427.
 */
export function payableSheetsKg(theoreticalRaw: bigint): bigint {
  if (theoreticalRaw < 0n) throw new Error('Вес не бывает отрицательным');
  const q = theoreticalRaw / RAW_KG;
  return (theoreticalRaw % RAW_KG) * 2n >= RAW_KG ? q + 1n : q;
}

/** Вес листов к оплате строкой «428.000» — для хранения в базе (numeric(12,3)). */
export function payableSheetsKgText(theoreticalRaw: bigint): string {
  return `${payableSheetsKg(theoreticalRaw)}.000`;
}

/** Точный теоретический вес строкой с тремя знаками: 427 800 000 000 → «427.800». */
export function rawKgText(raw: bigint): string {
  const unit = RAW_KG / 1000n;
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const g = abs / unit + ((abs % unit) * 2n >= unit ? 1n : 0n);
  const s = g.toString().padStart(4, '0');
  return `${neg && g > 0n ? '-' : ''}${s.slice(0, -3)}.${s.slice(-3)}`;
}

// ---------- Ответы сервера ----------

export interface CatalogRef {
  id: string;
  name: string;
}

export interface PriceInfo {
  entryId: string;
  basePrice: number;
  /** Видят владелец, главный менеджер и менеджеры (для скидки в заказе); остальным — null. */
  maxDiscount: number | null;
  minPrice: number | null;
  minQtyForDiscount: string | null;
  managerFloor: number | null;
  since: string;
  by: string | null;
  /** Цена с резкой (ВР-4, docs/20): своя цена, скидка, минимум и нижний предел; null — не задана. */
  cut: CutPriceInfo | null;
}

export interface CutPriceInfo {
  basePrice: number;
  maxDiscount: number | null;
  minPrice: number | null;
  managerFloor: number | null;
}

/** Цена с резкой при сохранении цены (ВР-4): своя цена, максимальная скидка и минимальная цена. */
export interface CutPriceTerms {
  basePrice: number;
  maxDiscount: number;
  minPrice: number | null;
}

/** Товары, у которых бывает цена с резкой: рулонная бумага (листы и рулон с резкой). */
export const hasCutPrice = (c: Category): boolean => c === 'roll_paper';

export interface CatalogFormat {
  id: string;
  widthCm: string;
  /** Только у листов из Китая. */
  lengthCm: string | null;
  sheetsPerPack: number | null;
  active: boolean;
  /** Цена пачки этого формата (листы из Китая, Ц4-3). */
  price: PriceInfo | null;
}

export interface CatalogProduct {
  id: string;
  category: Category;
  manufacturer: CatalogRef;
  type: CatalogRef;
  densityGsm: number | null;
  active: boolean;
  formats: CatalogFormat[];
  /** Цена за кг (рулоны и ламинация). */
  price: PriceInfo | null;
}

export interface PriceHistoryEntry {
  id: string;
  at: string;
  by: string | null;
  formatId: string | null;
  basePrice: number;
  maxDiscount: number;
  minPrice: number | null;
  minQtyForDiscount: string | null;
  reason: string | null;
  massChange: boolean;
  cutPrice: number | null;
  cutMaxDiscount: number | null;
  cutMinPrice: number | null;
}

export interface CatalogRefs {
  manufacturers: CatalogRef[];
  paperTypes: CatalogRef[];
  laminateTypes: CatalogRef[];
}

/** Строка предпросмотра массового изменения (№147). */
export interface MassChangeRow {
  productId: string;
  formatId: string | null;
  label: string;
  entryId: string;
  oldPrice: number;
  newPrice: number;
  /** Новая цена нарушает условия (например, ниже минимальной) — такие строки не меняются. */
  problem: PriceTermsProblem | null;
}
