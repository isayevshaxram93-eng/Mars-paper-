/**
 * Роли сотрудников Этапа 1 — ТЗ 1.1, раздел 8 «Права сотрудников».
 * Права для каждой роли реализуются на Шаге 2; здесь только перечень.
 */
export const ROLES = [
  'owner', // Владелец
  'chief_manager', // Главный менеджер
  'manager', // Менеджер
  'cashier', // Кассир
  'accountant', // Бухгалтер
  'warehouse', // Заведующий складом / уполномоченный
  'cutter', // Резчик (минимальная роль Этапа 1, У-2)
] as const;

export type Role = (typeof ROLES)[number];

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}
