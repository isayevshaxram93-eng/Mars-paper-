import { describe, expect, it } from 'vitest';
import { billedWeightKg, sheetsWeightKg, sheetsWeightRaw } from './catalog';
import { allocateConsumption, reserveTenths, sheetCountWithin, splitProportional, sumByCount, sumByWeight, sumSheets, weightDeviation } from './orders';

describe('расчёты заказа', () => {
  it('сумма по весу — целые сумы, половина вверх (Ц4-2, В-04)', () => {
    expect(sumByWeight('741.520', 14_700)).toBe(10_900_344);
    expect(sumByWeight('1210.3', 12_345)).toBe(14_941_154); // 14 941 153,5 → вверх
    expect(sumByWeight('0.1', 4)).toBe(0); // 0,4 → 0
    expect(sumByWeight('0.1', 5)).toBe(1); // 0,5 → 1
    expect(sumByCount(2, 305_000)).toBe(610_000);
  });

  it('резерв листов округляется до 0,1 кг', () => {
    expect(reserveTenths('741.520')).toBe(7415);
    expect(reserveTenths('499.956')).toBe(5000);
    expect(reserveTenths('300.030')).toBe(3000);
    expect(reserveTenths('0.050')).toBe(1);
  });

  it('пропорциональное деление: сумма частей ровно равна целому', () => {
    expect(splitProportional(10, [1, 1, 1])).toEqual([4, 3, 3]);
    expect(splitProportional(100, [2001, 1000])).toEqual([67, 33]);
    expect(splitProportional(5, [0, 0])).toEqual([0, 0]);
    const parts = splitProportional(3101, [2001, 1000, 7]);
    expect(parts.reduce((s, x) => s + x, 0)).toBe(3101);
  });

  it('расход рулона закрывает резерв выбранных заказов, остальное — сверх резерва (З6-3, З6-4)', () => {
    // Пример владельца: 800 − 295 = 505 кг, резерв заказа 500 кг
    expect(allocateConsumption(5050, [5000])).toEqual({ shares: [5000], extra: 50 });
    // Два заказа из одного рулона
    expect(allocateConsumption(3101, [2001, 1000])).toEqual({ shares: [2001, 1000], extra: 100 });
    // Рулон закончился раньше: расход делится по резервам, без отходов
    expect(allocateConsumption(500, [700, 300])).toEqual({ shares: [350, 150], extra: 0 });
    // Резерв уже закрыт — весь расход сверх резерва, чужие резервы не трогаются
    expect(allocateConsumption(1000, [0])).toEqual({ shares: [0], extra: 1000 });
  });
});

describe('Л-1: вес к оплате и сумма листов (docs/17)', () => {
  it('62×104 см, 230 г/м², 5000 листов = 741,52 кг до поправки', () => {
    const raw = sheetsWeightRaw('62', '104', 230, 5000);
    expect(raw).toBe(741_520_000_000n);
    expect(sheetsWeightKg('62', '104', 230, 5000)).toBe('741.520');
  });
  it('поправка +0,75 % применяется один раз: 150 кг → 151,125 кг', () => {
    // 150 кг: 100×100 см, 150 г/м², 1000 листов = 1 м² × 0,15 кг × 1000.
    const raw = sheetsWeightRaw('100', '100', 150, 1000);
    expect(billedWeightKg(raw)).toBe('151.125');
    expect(billedWeightKg(sheetsWeightRaw('62', '104', 230, 5000))).toBe('747.081'); // 747,0814
  });
  it('сумма округляется один раз до сума от точного веса', () => {
    const raw = sheetsWeightRaw('100', '100', 150, 1000);
    expect(sumSheets(raw, 10_000)).toBe(1_511_250);
    // 741,52 × 1,0075 × 14 700 = 10 982 096,58 → 10 982 097
    expect(sumSheets(sheetsWeightRaw('62', '104', 230, 5000), 14_700)).toBe(10_982_097);
    // 0,1809867 кг × 1,0075 × 3 = 0,547… → 1 (половина вверх)
    expect(sumSheets(sheetsWeightRaw('61', '86', 115, 3), 3)).toBe(1);
  });
  it('несколько заказов на один рулон: поправка у каждого своя, без двойного начисления', () => {
    const a = sheetsWeightRaw('100', '100', 150, 1000);
    const b = sheetsWeightRaw('100', '100', 200, 1000);
    expect([billedWeightKg(a), billedWeightKg(b), billedWeightKg(a)]).toEqual(['151.125', '201.500', '151.125']);
    // Сумма по заказам = поправка к общему весу (поправка линейна, не накапливается).
    expect(billedWeightKg(a + b + a)).toBe('503.750');
  });
  it('целый рулон 800 кг оплачивается как 800 кг, а не 806', () => {
    expect(sumByWeight('800.0', 10_000)).toBe(8_000_000);
  });
  it('допуск веса ±2 кг включительно (Л-5)', () => {
    const raw = sheetsWeightRaw('100', '100', 150, 1000); // к оплате 151,125
    expect(weightDeviation(1531, raw)).toEqual({ diffKg: '1.975', within: true });
    expect(weightDeviation(1491, raw)).toEqual({ diffKg: '-2.025', within: false });
    const exact = sheetsWeightRaw('100', '100', 200, 1000); // 201,5
    expect(weightDeviation(2035, exact)).toEqual({ diffKg: '2.000', within: true });
    expect(weightDeviation(1995, exact)).toEqual({ diffKg: '-2.000', within: true });
    expect(weightDeviation(2036, exact).within).toBe(false);
  });
  it('допуск количества ±100 включительно (Л-6)', () => {
    expect(sheetCountWithin(5100, 5000, 100)).toBe(true);
    expect(sheetCountWithin(4900, 5000, 100)).toBe(true);
    expect(sheetCountWithin(5101, 5000, 100)).toBe(false);
    expect(sheetCountWithin(4899, 5000, 100)).toBe(false);
  });
  it('пересчёт по фактическому количеству: 5080 и 4920 листов', () => {
    const p = 14_700;
    expect(sumSheets(sheetsWeightRaw('62', '104', 230, 5080), p)).toBe(11_157_810); // 753,38432 кг × 1,0075 × 14 700 = 11 157 810,13
    expect(sumSheets(sheetsWeightRaw('62', '104', 230, 4920), p)).toBe(10_806_383);
  });
});
