/**
 * Языки интерфейса — К-4, №38: русский и узбекский (латиница),
 * язык выбирает сам сотрудник.
 */
export const LOCALES = ['ru', 'uz-Latn'] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'ru';

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}
