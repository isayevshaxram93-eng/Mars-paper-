import { describe, expect, it } from 'vitest';
import { RAW_KG, payableSheetsKg, payableSheetsKgText, rawKgText, sheetsWeightKg, sheetsWeightRaw } from './catalog';
import { allocateConsumption, maxSheetsForTenths, reserveTenths, sheetCountWithin, splitProportional, sumByCount, sumByWeight, sumSheets, weightDeviation } from './orders';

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

describe('ВР-1…ВР-16: расчётный вес листов в целых кг, без +0,75 % (docs/20)', () => {
  it('1. 62×100 см, 230 г/м², 3000 листов = 427,8 кг точно', () => {
    const raw = sheetsWeightRaw('62', '100', 230, 3000);
    expect(raw).toBe(427_800_000_000n);
    expect(rawKgText(raw)).toBe('427.800');
    expect(sheetsWeightKg('62', '104', 230, 5000)).toBe('741.520');
  });
  it('2. округление до целого кг: 427,2→427; 427,5→428; 427,8→428; 428,2→428; 428,5→429', () => {
    const kg = (tenthsKg: number) => payableSheetsKg(BigInt(tenthsKg) * (RAW_KG / 10n));
    expect([4272, 4275, 4278, 4282, 4285].map((x) => Number(kg(x)))).toEqual([427, 428, 428, 428, 429]);
    expect(payableSheetsKg(sheetsWeightRaw('62', '100', 230, 3000))).toBe(428n);
    expect(payableSheetsKgText(sheetsWeightRaw('62', '100', 230, 3000))).toBe('428.000');
    // Граница 0,5 кг точно: 499 999 999 единиц — вниз, 500 000 000 — вверх
    expect(payableSheetsKg(427_499_999_999n)).toBe(427n);
    expect(payableSheetsKg(427_500_000_000n)).toBe(428n);
  });
  it('3–4. стоимость 428 × 15 500 = 6 634 000 сум; поправки +0,75 % нет', () => {
    const raw = sheetsWeightRaw('62', '100', 230, 3000);
    expect(sumSheets(raw, 15_500)).toBe(6_634_000);
    expect(sumSheets(raw, 15_000)).toBe(6_420_000); // Z-000001 по цене оформления
    expect(sumSheets(sheetsWeightRaw('100', '100', 150, 1000), 10_000)).toBe(1_500_000); // 150 кг, а не 151,125
  });
  it('5–7. вес резчика — только контроль: 429 кг в допуске, 435 кг — предупреждение; допуск ±2 кг включительно', () => {
    const raw = sheetsWeightRaw('62', '100', 230, 3000); // 427,8
    expect(weightDeviation(4290, raw)).toEqual({ diffKg: '1.200', within: true, percent: '0.28' });
    expect(weightDeviation(4350, raw)).toEqual({ diffKg: '7.200', within: false, percent: '1.68' });
    expect(weightDeviation(4298, raw).within).toBe(true); // +2,0
    expect(weightDeviation(4299, raw).within).toBe(false); // +2,1
    expect(weightDeviation(4258, raw)).toMatchObject({ diffKg: '-2.000', within: true });
    expect(weightDeviation(4257, raw)).toMatchObject({ diffKg: '-2.100', within: false, percent: '-0.49' });
  });
  it('8. допуск количества ±100 включительно (Л-6, ВР-11)', () => {
    expect(sheetCountWithin(3100, 3000, 100)).toBe(true);
    expect(sheetCountWithin(2900, 3000, 100)).toBe(true);
    expect(sheetCountWithin(3101, 3000, 100)).toBe(false);
    expect(sheetCountWithin(2899, 3000, 100)).toBe(false);
  });
  it('9–13. пересчёт по принятому количеству: 3080, 2920, 3250 и 3000', () => {
    const sum = (n: number) => sumSheets(sheetsWeightRaw('62', '100', 230, n), 15_500);
    expect(payableSheetsKg(sheetsWeightRaw('62', '100', 230, 3080))).toBe(439n); // 439,208
    expect(sum(3080)).toBe(6_804_500);
    expect(payableSheetsKg(sheetsWeightRaw('62', '100', 230, 2920))).toBe(416n); // 416,392
    expect(sum(2920)).toBe(6_448_000);
    expect(payableSheetsKg(sheetsWeightRaw('62', '100', 230, 3250))).toBe(463n); // 463,45
    expect(sum(3250)).toBe(7_176_500);
    expect(sum(3000)).toBe(6_634_000);
  });
  it('15. смешанный заказ: сначала сумма количества, одно округление (200 + 310 = 510 листов → 73 кг)', () => {
    const once = payableSheetsKg(sheetsWeightRaw('62', '100', 230, 510)); // 72,726
    const twice = payableSheetsKg(sheetsWeightRaw('62', '100', 230, 200)) + payableSheetsKg(sheetsWeightRaw('62', '100', 230, 310)); // 29 + 44
    expect(once).toBe(73n);
    expect(twice).toBe(73n);
    expect(sumSheets(sheetsWeightRaw('62', '100', 230, 510), 15_500)).toBe(1_131_500);
    // Двойное округление дало бы другой результат: 3 × (0,4 кг) = 0 кг вместо 1 кг
    expect(payableSheetsKg(sheetsWeightRaw('100', '100', 100, 12))).toBe(1n); // 1,2 кг
    expect(payableSheetsKg(sheetsWeightRaw('100', '100', 100, 4)) * 3n).toBe(0n);
  });
  it('18–19. целый рулон — точный вес 0,1 кг (ВР-15): 800 и 312,4 кг по обеим ценам', () => {
    expect(sumByWeight('800.0', 15_000)).toBe(12_000_000);
    expect(sumByWeight('800.0', 15_500)).toBe(12_400_000);
    expect(sumByWeight('312.4', 15_000)).toBe(4_686_000);
    expect(sumByWeight('312.4', 15_500)).toBe(4_842_200);
  });
});

describe('нехватка бумаги в форме заказа: максимум листов из свободного остатка', () => {
  it('свободно 183,7 кг, лист 62×100, 230 г — не больше 1288 листов', () => {
    expect(maxSheetsForTenths('62', '100', 230, 1837)).toBe(1288);
    // 1288 листов = 183,6688 кг ≤ 183,7; 1289 листов = 183,8114 кг > 183,7
    expect(Number(sheetsWeightRaw('62', '100', 230, 1288))).toBeLessThanOrEqual(183.7e9);
    expect(Number(sheetsWeightRaw('62', '100', 230, 1289))).toBeGreaterThan(183.7e9);
    expect(reserveTenths(sheetsWeightKg('62', '100', 230, 1288))).toBeLessThanOrEqual(1837);
  });
  it('ровно 427,8 кг — ровно 3000 листов; нет свободной бумаги — 0', () => {
    expect(maxSheetsForTenths('62', '100', 230, 4278)).toBe(3000);
    expect(maxSheetsForTenths('62', '100', 230, 0)).toBe(0);
    expect(maxSheetsForTenths('62', '100', 230, -5)).toBe(0);
  });
});
