import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Техническая таблица Шага 1: служебные сведения об установке
 * (номер установки, дата создания базы). Бизнес-таблицы появятся
 * на своих шагах, каждая — отдельной миграцией.
 */
export const appMeta = pgTable('app_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
