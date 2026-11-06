import { describe, expect, it } from 'vitest';
import { kgToTenths, parseKg, sumKg, tenthsToKg } from './stock';

describe('вес с точностью 0,1 кг (В-01)', () => {
  it('ввод веса: запятая и точка, без лишних знаков', () => {
    expect(parseKg('755,5')).toBe(7555);
    expect(parseKg(' 780.0 ')).toBe(7800);
    expect(parseKg('0')).toBe(0);
    for (const bad of ['12.34', '-5', 'abc', '', '1,2,3']) expect(parseKg(bad), bad).toBeNull();
  });

  it('сумма весов без ошибок двоичной арифметики', () => {
    expect(sumKg(['0.1', '0.2'])).toBe('0.3');
    expect(sumKg(['755.0', '780.5', '700.0', '312.4'])).toBe('2547.9');
    expect(tenthsToKg(-4676)).toBe('-467.6');
    expect(kgToTenths('-467.6')).toBe(-4676);
  });
});
