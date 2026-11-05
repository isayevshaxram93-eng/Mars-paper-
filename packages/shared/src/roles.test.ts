import { describe, expect, it } from 'vitest';
import { ROLES, isRole } from './roles';
import { LOCALES, isLocale } from './locales';

describe('справочники', () => {
  it('содержит семь ролей Этапа 1 из ТЗ 1.1', () => {
    expect(ROLES).toHaveLength(7);
    expect(isRole('cutter')).toBe(true);
    expect(isRole('admin')).toBe(false);
  });

  it('поддерживает только русский и узбекский (латиница)', () => {
    expect(LOCALES).toEqual(['ru', 'uz-Latn']);
    expect(isLocale('uz-Latn')).toBe(true);
    expect(isLocale('uz-Cyrl')).toBe(false);
  });
});
