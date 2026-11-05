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
      if (!k.startsWith('lang.')) expect(v, k).not.toBe(flatRu[k]);
    }
  });

  it('в узбекской латинице используется знак ʻ (U+02BB), а не похожие апострофы', () => {
    const all = keys(uzLatn)
      .map((k) => k.split('.').reduce<any>((o, p) => o[p], uzLatn) as string)
      .join(' ');
    expect(all).not.toMatch(/[oOgG][‘’'`]/u);
  });
});
