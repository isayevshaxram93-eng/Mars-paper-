import { Inject, Injectable } from '@nestjs/common';
import type { Category, ReportSection, ReportView } from '@mars/shared';
import type { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { CatalogService } from '../catalog/catalog.service';
import type { Database } from '../db/client';
import { DB, PG_POOL } from '../db/db.tokens';
import type { DocLang } from '../documents/templates';

export type PriceListMode = 'prices' | 'stock' | 'units';

const TX = {
  ru: {
    title: 'Прайс-лист',
    modes: { prices: 'Цены', stock: 'Цены и общие остатки', units: 'Цены и вес каждого рулона' },
    cats: { roll_paper: 'Рулонная бумага', china_sheets: 'Листы из Китая', laminate: 'Ламинация' } as Record<Category, string>,
    c: { item: 'Товар', density: 'Плотность, г/м²', format: 'Формат, см', pack: 'Листов в пачке', price: 'Цена, сум', unit: 'Единица', free: 'Свободно, кг', freeN: 'Свободно, шт.', roll: 'Рулон', kg: 'Вес, кг' },
    units: { kg: 'за кг', pack: 'за пачку' },
    note: 'Цены в сумах (Ц4-2). Остатки — на момент выгрузки.',
    rows: 'Позиций',
  },
  'uz-Latn': {
    title: 'Narxlar roʻyxati',
    modes: { prices: 'Narxlar', stock: 'Narxlar va umumiy qoldiqlar', units: 'Narxlar va har bir rulon ogʻirligi' },
    cats: { roll_paper: 'Rulonli qogʻoz', china_sheets: 'Xitoy varaqlari', laminate: 'Laminatsiya' } as Record<Category, string>,
    c: { item: 'Tovar', density: 'Zichligi, g/m²', format: 'Format, sm', pack: 'Pachkadagi varaqlar', price: 'Narxi, soʻm', unit: 'Birlik', free: 'Boʻsh, kg', freeN: 'Boʻsh, dona', roll: 'Rulon', kg: 'Ogʻirlik, kg' },
    units: { kg: 'kg uchun', pack: 'pachka uchun' },
    note: 'Narxlar soʻmda (Ts4-2). Qoldiqlar — yuklab olingan paytdagi.',
    rows: 'Pozitsiyalar',
  },
} as const;

/**
 * Прайс-лист Excel и PDF (№95–97, R-171, R-172, У9-23): логотип и дата, три варианта — только цены,
 * с общими остатками, с весом каждого рулона. Только сумы (Ц4-2), без себестоимости.
 */
@Injectable()
export class PriceListService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly catalog: CatalogService,
    private readonly audit: AuditService,
  ) {}

  async build(ctx: AuthContext, mode: PriceListMode, lang: DocLang): Promise<ReportView> {
    const x = TX[lang];
    const list = await this.catalog.list(ctx, { includeInactive: false });
    const { rows: units } = await this.pool.query(
      `select u.product_id, u.format_id, u.number, u.current_weight_kg as kg from stock_units u where u.state = 'free' order by u.number`,
    );
    const free = (pid: string, fid?: string) => units.filter((u) => u.product_id === pid && (!fid || u.format_id === fid));
    const kg = (us: Array<{ kg: string }>) => Number(us.reduce((s, u) => s + Number(u.kg), 0).toFixed(3));
    const rows: Array<Record<string, string | number | null>> = [];
    for (const p of list) {
      const item = `${x.cats[p.category]} · ${p.manufacturer.name} ${p.type.name}`;
      if (p.category === 'china_sheets') {
        for (const f of p.formats.filter((v) => v.price && v.active)) {
          const us = free(p.id, f.id);
          rows.push({ item, density: p.densityGsm, format: `${f.widthCm}×${f.lengthCm}`, pack: f.sheetsPerPack, price: f.price!.basePrice, unit: x.units.pack, freeN: us.length, free: null, roll: mode === 'units' ? us.map((u) => u.number).join(', ') : null });
        }
      } else if (p.price) {
        for (const f of p.formats.filter((v) => v.active)) {
          const us = free(p.id, f.id);
          if (mode === 'units' && us.length) {
            for (const u of us) rows.push({ item, density: p.densityGsm, format: f.widthCm, pack: null, price: p.price.basePrice, unit: x.units.kg, roll: u.number, kg: Number(Number(u.kg).toFixed(1)) });
          } else {
            rows.push({ item, density: p.densityGsm, format: f.widthCm, pack: null, price: p.price.basePrice, unit: x.units.kg, freeN: us.length, free: kg(us), roll: null, kg: null });
          }
        }
      }
    }
    const c = x.c;
    const base = [
      { key: 'item', label: c.item, type: 'text' as const },
      { key: 'density', label: c.density, type: 'int' as const },
      { key: 'format', label: c.format, type: 'text' as const },
      { key: 'pack', label: c.pack, type: 'int' as const },
      { key: 'price', label: c.price, type: 'sum' as const },
      { key: 'unit', label: c.unit, type: 'text' as const },
    ];
    const extra =
      mode === 'prices'
        ? []
        : mode === 'stock'
          ? [
              { key: 'freeN', label: c.freeN, type: 'int' as const },
              { key: 'free', label: c.free, type: 'kg' as const },
            ]
          : [
              { key: 'roll', label: c.roll, type: 'text' as const },
              { key: 'kg', label: c.kg, type: 'kg' as const },
            ];
    const section: ReportSection = { key: 'prices', title: x.modes[mode], columns: [...base, ...extra], rows, total: null };
    const today = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Tashkent' }).format(new Date());
    return {
      kind: 'stock',
      title: x.title,
      period: `${today} · ${x.note}`,
      generatedAt: new Date().toISOString(),
      filters: { from: '', to: '' },
      summary: [{ label: x.rows, value: rows.length, type: 'int' }],
      sections: [section],
      options: { managers: [] },
    };
  }

  async logExport(ctx: AuthContext, mode: PriceListMode, format: string, ip: string | null) {
    await this.audit.write(this.db, { actorId: ctx.user.id, action: 'pricelist.exported', objectType: 'report', objectId: 'pricelist', newValues: { mode, format }, ip });
  }
}
