import { describe, expect, it } from 'vitest';
import { allocateConsumption, reserveTenths, splitProportional, sumByCount, sumByWeight } from './orders';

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
