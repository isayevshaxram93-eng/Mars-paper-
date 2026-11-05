import { describe, expect, it } from 'vitest';
import { formatPhone, isValidInn, isValidPhone, normalizeInn, normalizeName, normalizePhone } from './clients';

describe('проверка дублей клиентов (№88): приведение к единому виду', () => {
  it('один и тот же телефон в разной записи', () => {
    for (const p of ['90 123-45-67', '+998 (90) 123 45 67', '998901234567', '901234567', '8 901234567']) {
      expect(normalizePhone(p), p).toBe('998901234567');
    }
    expect(formatPhone('998901234567')).toBe('+998 90 123-45-67');
    expect(isValidPhone('12345')).toBe(false);
    expect(isValidPhone('+7 495 123-45-67')).toBe(true);
  });

  it('одно и то же название: регистр, кавычки, дефисы, ё и форма собственности не важны', () => {
    const base = normalizeName('Гама Принт');
    for (const n of ['ООО «Гама-Принт»', '"гама принт"', 'Гама  Принт ООО', 'ГАМА-ПРИНТ']) {
      expect(normalizeName(n), n).toBe(base);
    }
    expect(normalizeName('Oʻzbek Qogʻoz MChJ')).toBe(normalizeName("O'zbek Qog'oz"));
    expect(normalizeName('Зелёный лист')).toBe(normalizeName('Зеленый лист'));
    expect(normalizeName('Гама Принт')).not.toBe(normalizeName('Гама Пресс'));
    // Название только из формы собственности не превращается в пустую строку
    expect(normalizeName('ООО')).toBe('ооо');
  });

  it('ИНН (STIR): 9 цифр у организации или 14 у физического лица', () => {
    expect(normalizeInn('301 234 567')).toBe('301234567');
    expect(isValidInn('301234567')).toBe(true);
    expect(isValidInn('12345678901234')).toBe(true);
    expect(isValidInn('12345')).toBe(false);
  });
});
