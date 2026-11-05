import { DEFAULT_LOCALE, isLocale, type Locale } from '@mars/shared';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { ru } from './ru';
import { uzLatn } from './uz-Latn';

const STORAGE_KEY = 'mars.locale';

/** Язык, выбранный на этом устройстве. На Шаге 2 он будет храниться в профиле сотрудника (К-4). */
export function readSavedLocale(): Locale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return isLocale(saved) ? saved : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

export async function setLocale(locale: Locale): Promise<void> {
  try {
    localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    /* хранилище недоступно — язык действует до перезагрузки */
  }
  document.documentElement.lang = locale === 'uz-Latn' ? 'uz-Latn' : 'ru';
  await i18next.changeLanguage(locale);
}

export function initI18n(): typeof i18next {
  const locale = readSavedLocale();
  document.documentElement.lang = locale;
  void i18next.use(initReactI18next).init({
    resources: { ru: { translation: ru }, 'uz-Latn': { translation: uzLatn } },
    lng: locale,
    fallbackLng: 'ru',
    interpolation: { escapeValue: false },
    returnNull: false,
  });
  return i18next;
}
