import { describe, expect, it } from 'vitest';
import {
  ASSIGNABLE_ROLES,
  PERMISSIONS,
  ROLE_PERMISSIONS,
  canManageStaffMember,
  canOpenScreen,
  hasPermission,
  type Permission,
} from './permissions';
import { ROLES, type Role } from './roles';

/**
 * Таблица раздела 8 ТЗ 1.1, переписанная независимо от кода:
 * столбцы — Владелец, ГМ, Менеджер, Кассир, Бухгалтер, Склад, Резчик.
 * «+» — право есть, «.» — нет.
 */
const TZ_TABLE: Array<[Permission, string]> = [
  ['clients.all', '++.....'],
  ['clients.own', '..+....'],
  ['clients.confirm', '++.....'],
  ['stock.view', '++++++.'],
  ['stock.view_for_roll_pick', '......+'],
  ['prices.manage', '++.....'],
  ['orders.all', '++.....'],
  ['orders.own', '..+....'],
  ['approvals.decide', '++.....'],
  ['approvals.request', '..+....'],
  ['sheets_weight.all', '.+.....'],
  ['sheets_weight.own', '..+....'],
  ['payments.cash', '...+...'],
  ['payments.bank', '....+..'],
  // Ф8-6: карту вносят кассир и бухгалтер.
  ['payments.card', '...++..'],
  ['payments.control', '....+..'],
  // Ф8-7: отменяют оплату бухгалтер и владелец.
  ['payments.cancel', '+...+..'],
  ['refunds.approve', '++.....'],
  // Замечание приёмки №1: запрос на возврат аванса создаёт и бухгалтер.
  ['refunds.request', '.++.+..'],
  ['refunds.payout', '...++..'],
  ['refunds.offset', '....+..'],
  // Ф8-4, К3-6: лимит устанавливают владелец и главный менеджер.
  ['credit.manage', '++.....'],
  ['receiving.enter', '++.....'],
  ['receiving.confirm', '.....+.'],
  ['cutting.work', '......+'],
  ['issue.goods', '.....+.'],
  ['stock_adjust.enter', '.....+.'],
  ['stock_adjust.confirm', '.+.....'],
  ['delegation.assign', '+......'],
  ['staff.manage', '++.....'],
  ['journal.view', '+......'],
  ['backups.manage', '+......'],
  // Шаг 9 (docs/18): У9-17 — настройки; У9-13 — отчёты; У9-15 — напоминания; У9-24 — счета.
  ['settings.manage', '++.....'],
  ['reports.all', '++.....'],
  ['reports.finance', '....+..'],
  ['reports.own', '..+....'],
  ['reminders.any', '++.....'],
  ['reminders.own', '..+....'],
  ['invoices.view', '...++..'],
];
const COLS: Role[] = ['owner', 'chief_manager', 'manager', 'cashier', 'accountant', 'warehouse', 'cutter'];

describe('права сотрудников (ТЗ 1.1, раздел 8)', () => {
  it('таблица в коде совпадает с таблицей ТЗ для каждой роли и каждого действия', () => {
    expect(TZ_TABLE.map(([p]) => p).sort()).toEqual([...PERMISSIONS].sort());
    expect([...COLS].sort()).toEqual([...ROLES].sort());
    for (const [perm, row] of TZ_TABLE) {
      COLS.forEach((role, i) => {
        expect(ROLE_PERMISSIONS[role].includes(perm), `${role} → ${perm}`).toBe(row[i] === '+');
      });
    }
  });

  it('временный заместитель получает права склада только в срок назначения (№22, У9-23)', () => {
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const past = new Date(Date.now() - 1000).toISOString();
    expect(hasPermission({ role: 'manager', staffAdmin: false, deputyUntil: later }, 'issue.goods')).toBe(true);
    expect(hasPermission({ role: 'manager', staffAdmin: false, deputyUntil: later }, 'receiving.confirm')).toBe(true);
    expect(hasPermission({ role: 'manager', staffAdmin: false, deputyUntil: past }, 'issue.goods')).toBe(false);
    expect(hasPermission({ role: 'manager', staffAdmin: false, deputyUntil: null }, 'issue.goods')).toBe(false);
    // Права склада не добавляют прав управления складом
    expect(hasPermission({ role: 'manager', staffAdmin: false, deputyUntil: later }, 'stock_adjust.confirm')).toBe(false);
  });

  it('главный менеджер управляет сотрудниками только с полномочием владельца (В-22)', () => {
    expect(hasPermission({ role: 'chief_manager', staffAdmin: true }, 'staff.manage')).toBe(true);
    expect(hasPermission({ role: 'chief_manager', staffAdmin: false }, 'staff.manage')).toBe(false);
    expect(hasPermission({ role: 'owner', staffAdmin: false }, 'staff.manage')).toBe(true);
    // Флаг не даёт прав другим ролям
    expect(hasPermission({ role: 'manager', staffAdmin: true }, 'staff.manage')).toBe(false);
  });

  it('владельца не меняет никто, свою запись — тоже нельзя', () => {
    const owner = { id: 'o', role: 'owner' as const, staffAdmin: false };
    const gm = { id: 'g', role: 'chief_manager' as const, staffAdmin: true };
    expect(canManageStaffMember(gm, { id: 'o', role: 'owner' })).toBe(false);
    expect(canManageStaffMember(gm, { id: 'g', role: 'chief_manager' })).toBe(false);
    expect(canManageStaffMember(gm, { id: 'm', role: 'manager' })).toBe(true);
    expect(canManageStaffMember(owner, { id: 'g', role: 'chief_manager' })).toBe(true);
    expect(canManageStaffMember(owner, { id: 'o', role: 'owner' })).toBe(false);
    expect(ASSIGNABLE_ROLES).not.toContain('owner');
  });

  it('разделы: «Управление» — руководство, бухгалтер и менеджер (свои отчёты); склад, касса и резчик — нет', () => {
    for (const role of ROLES) {
      const a = { role, staffAdmin: true };
      expect(canOpenScreen(a, 'home')).toBe(true);
      expect(canOpenScreen(a, 'profile')).toBe(true);
      expect(canOpenScreen(a, 'management')).toBe(['owner', 'chief_manager', 'manager', 'accountant'].includes(role));
      expect(hasPermission(a, 'staff.manage')).toBe(role === 'owner' || role === 'chief_manager');
      expect(hasPermission(a, 'journal.view')).toBe(role === 'owner');
      expect(canOpenScreen(a, 'clients')).toBe(['owner', 'chief_manager', 'manager'].includes(role));
      expect(canOpenScreen(a, 'catalog')).toBe(role !== 'cutter');
    }
  });
});
