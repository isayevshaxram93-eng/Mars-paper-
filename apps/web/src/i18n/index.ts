import { DEFAULT_LOCALE, isLocale, type Locale } from '@mars/shared';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { ru } from './ru';
import { uzLatn } from './uz-Latn';

const STORAGE_KEY = 'mars.locale';

/**
 * Язык до входа — тот, что выбран на этом устройстве в прошлый раз.
 * После входа действует язык из профиля сотрудника (К-4): он одинаков на всех его устройствах.
 */
export function readSavedLocale(): Locale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return isLocale(saved) ? saved : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

/** Переключает язык на экране и запоминает его на этом устройстве. */
export async function setLocale(locale: Locale): Promise<void> {
  try {
    localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    /* хранилище недоступно — язык действует до перезагрузки */
  }
  document.documentElement.lang = locale;
  if (i18next.language !== locale) await i18next.changeLanguage(locale);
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

/** Формат даты и времени для языка интерфейса (часовой пояс — Ташкент). */
export function formatDateTime(iso: string, _locale: string, withSeconds = false): string {
  // Числовая дата одинакова для обоих языков: 05.11.2026, 14:30 — так принято в Узбекистане.
  return new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
    timeZone: 'Asia/Tashkent',
  }).format(new Date(iso));
}
