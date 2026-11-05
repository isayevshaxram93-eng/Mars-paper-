// Русские тексты интерфейса.
export const ru = {
  app: {
    title: 'Техническая основа',
    lead: 'Программа подготовлена к разработке. На этом экране видно, что сервер и база данных работают.',
  },
  lang: { label: 'Язык', ru: 'RU', uz: 'UZ' },
  status: {
    title: 'Состояние системы',
    server: 'Сервер программы',
    database: 'База данных',
    migrations: 'Применено миграций',
    version: 'Версия программы',
    checked: 'Проверено',
    ok: 'Работает',
    fail: 'Нет связи',
    loading: 'Проверяем…',
    retry: 'Проверить снова',
    hint: 'Если база не отвечает, запустите её командой «mp run db:start».',
  },
  next: {
    title: 'Следующий шаг',
    body: 'Шаг 2 — вход в программу, роли сотрудников, права доступа и выбор языка в профиле.',
  },
} as const;

type Widen<T> = { [K in keyof T]: T[K] extends string ? string : Widen<T[K]> };
export type Messages = Widen<typeof ru>;
