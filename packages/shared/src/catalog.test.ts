import { describe, expect, it } from 'vitest';
import {
  applyPercent,
  checkDiscount,
  managerFloor,
  priceTermsProblem,
  priceUnitOf,
  sheetsWeightKg,
  type PriceTerms,
} from './catalog';

const terms = (o: Partial<PriceTerms> = {}): PriceTerms => ({
  basePrice: 15_000,
  maxDiscount: 500,
  minPrice: null,
  minQtyForDiscount: null,
  ...o,
});

describe('цены и скидки (№14, №57, №93, П-09, П-10, Ц4-1)', () => {
  it('граница менеджера — большее из «цена − макс. скидка» и «минимальная цена» (Ц4-1)', () => {
    expect(managerFloor(terms())).toBe(14_500); // пример №15: 15 000 − 500
    expect(managerFloor(terms({ minPrice: 14_700 }))).toBe(14_700);
    expect(managerFloor(terms({ minPrice: 14_000 }))).toBe(14_500);
    expect(managerFloor(terms({ maxDiscount: 0 }))).toBe(15_000);
  });

  it('скидка в пределах лимита — без запроса; сверх лимита или ниже минимума — только по запросу', () => {
    expect(checkDiscount(terms(), 300, '100')).toMatchObject({ finalPrice: 14_700, needsApproval: false });
    expect(checkDiscount(terms(), 500, '100')).toMatchObject({ finalPrice: 14_500, needsApproval: false });
    expect(checkDiscount(terms(), 501, '100')).toMatchObject({ needsApproval: true, issues: ['over_max_discount'] });
    const r = checkDiscount(terms({ minPrice: 14_800 }), 300, '100');
    expect(r).toMatchObject({ finalPrice: 14_700, floor: 14_800, needsApproval: true, issues: ['below_min_price'] });
    // Скидка на товар не разрешена (максимум 0)
    expect(checkDiscount(terms({ maxDiscount: 0 }), 1, '100').needsApproval).toBe(true);
    expect(checkDiscount(terms({ maxDiscount: 0 }), 0, '100').needsApproval).toBe(false);
  });

  it('минимальный объём для скидки — необязательный параметр (П-09)', () => {
    const t = terms({ minQtyForDiscount: '1000' });
    expect(checkDiscount(t, 200, '999.9').issues).toEqual(['below_min_qty']);
    expect(checkDiscount(t, 200, '1000').needsApproval).toBe(false);
    expect(checkDiscount(t, 0, '10').needsApproval).toBe(false);
  });

  it('скидка не может быть отрицательной, дробной или съесть всю цену', () => {
    expect(() => checkDiscount(terms(), -1, '1')).toThrow();
    expect(() => checkDiscount(terms(), 0.5, '1')).toThrow();
    expect(() => checkDiscount(terms(), 15_000, '1')).toThrow();
  });

  it('проверка условий цены: без отрицательных, дробных и противоречивых значений', () => {
    expect(priceTermsProblem(terms())).toBeNull();
    expect(priceTermsProblem(terms({ basePrice: 0 }))).toBe('base_not_positive');
    expect(priceTermsProblem(terms({ basePrice: -5 }))).toBe('base_not_positive');
    expect(priceTermsProblem(terms({ basePrice: 15_000.5 }))).toBe('not_whole');
    expect(priceTermsProblem(terms({ maxDiscount: -1 }))).toBe('discount_negative');
    expect(priceTermsProblem(terms({ maxDiscount: 15_000 }))).toBe('discount_not_below_base');
    expect(priceTermsProblem(terms({ minPrice: 0 }))).toBe('min_not_positive');
    expect(priceTermsProblem(terms({ minPrice: 15_001 }))).toBe('min_above_base');
    expect(priceTermsProblem(terms({ minQtyForDiscount: '1,5' }))).toBe('min_qty_invalid');
    expect(priceTermsProblem(terms({ basePrice: 2_000_000_000 }))).toBe('too_large');
  });
});

describe('массовое изменение цен в процентах (№147, Ц4-2)', () => {
  it('округление до целого сума, половина — вверх', () => {
    expect(applyPercent(15_000, '5')).toBe(15_750);
    expect(applyPercent(15_000, '-5')).toBe(14_250);
    expect(applyPercent(15_000, '3.33')).toBe(15_500); // 15 499,5 → 15 500
    expect(applyPercent(12_345, '1.1')).toBe(12_481); // 12 480,795 → 12 481
    expect(applyPercent(12_345, '-1.1')).toBe(12_209); // 12 209,205 → 12 209
    expect(applyPercent(15_000, '+0')).toBe(15_000);
  });

  it('нет ошибок двоичной арифметики (0,1 + 0,2)', () => {
    // 10 × 1,15 в двоичной арифметике = 11,499999…; точный расчёт даёт 11,5 → 12
    expect(applyPercent(10, '15')).toBe(12);
  });

  it('неверный процент отклоняется', () => {
    expect(() => applyPercent(100, '5%')).toThrow();
    expect(() => applyPercent(100, '1.234')).toThrow();
  });
});

describe('единицы и вес (№1–2, №12, Ц4-3)', () => {
  it('рулоны и ламинация — за кг, листы из Китая — за пачку', () => {
    expect(priceUnitOf('roll_paper')).toBe('kg');
    expect(priceUnitOf('laminate')).toBe('kg');
    expect(priceUnitOf('china_sheets')).toBe('pack');
  });

  it('теоретический вес листов: проверочный пример ТЗ — 741,52 кг, вес листа не округляется', () => {
    expect(sheetsWeightKg('62', '104', 230, 5000)).toBe('741.520');
    expect(sheetsWeightKg('62.5', '88', 80, 1000)).toBe('44.000');
    expect(sheetsWeightKg('70', '100', 250, 1)).toBe('0.175');
    expect(sheetsWeightKg('61', '86', 115, 3)).toBe('0.181'); // 0,1809867 → 0,181
  });
});
