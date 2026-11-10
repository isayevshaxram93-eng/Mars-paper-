import { describe, expect, it } from 'vitest';
import { ru } from './ru';
import { uzLatn } from './uz-Latn';

function keys(obj: object, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([k, v]) =>
    typeof v === 'object' && v !== null ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`],
  );
}

describe('переводы', () => {
  it('у русского и узбекского одинаковый набор текстов', () => {
    expect(keys(uzLatn).sort()).toEqual(keys(ru).sort());
  });

  it('узбекские тексты не пустые и не совпадают с русскими', () => {
    const flatRu = Object.fromEntries(keys(ru).map((k) => [k, k.split('.').reduce<any>((o, p) => o[p], ru)]));
    for (const k of keys(uzLatn)) {
      const v = k.split('.').reduce<any>((o, p) => o[p], uzLatn) as string;
      expect(v.trim().length, k).toBeGreaterThan(0);
      // Не переводятся: названия языков, образцы ввода (…Ph), названия форматов файлов (Excel, PDF)
      // и строки только из подстановок и знаков.
      const neutral = k.startsWith('lang.') || k.endsWith('Ph') || k === 'mg.rep.excel' || k === 'mg.rep.pdf' || !/\p{L}/u.test(v.replace(/\{\{\w+\}\}/g, ''));
      if (!neutral) expect(v, k).not.toBe(flatRu[k]);
    }
  });

  it('в узбекской латинице используется знак ʻ (U+02BB), а не похожие апострофы', () => {
    const all = keys(uzLatn)
      .map((k) => k.split('.').reduce<any>((o, p) => o[p], uzLatn) as string)
      .join(' ');
    expect(all).not.toMatch(/[oOgG][‘’'`]/u);
  });
});

describe('журнал действий', () => {
  it('у каждого действия журнала есть подпись на обоих языках', async () => {
    const { AUDIT_ACTIONS } = await import('@mars/shared');
    for (const action of AUDIT_ACTIONS) {
      const [group, name] = action.split('.') as [string, string];
      for (const dict of [ru, uzLatn]) {
        const text = (dict.journal.actions as Record<string, Record<string, string>>)[group]?.[name];
        expect(text, action).toBeTruthy();
      }
    }
  });
});
