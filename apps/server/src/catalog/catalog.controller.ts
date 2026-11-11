import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Res } from '@nestjs/common';
import {
  CATEGORIES,
  DENSITY_MAX,
  DENSITY_MIN,
  PERCENT_PATTERN,
  PRICE_MAX,
  SIZE_PATTERN,
  type Category,
} from '@mars/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { ClientIp, CurrentAuth, RequirePermission, type AuthContext } from '../auth/auth.decorators';
import { parseBody } from '../common/errors';
import { CatalogService } from './catalog.service';

const uuid = z.string().regex(/^[0-9a-f-]{36}$/i);
const optUuid = uuid.nullish().transform((v) => v ?? null);
const name = z
  .string()
  .trim()
  .max(100)
  .nullish()
  .transform((v) => v || null);
const sizeCm = z
  .string()
  .trim()
  .transform((v) => v.replace(',', '.'))
  .refine((v) => SIZE_PATTERN.test(v) && Number(v) >= 1 && Number(v) <= 1000, 'size');
const wholeSum = z.number().int().min(0).max(PRICE_MAX);

const ListQuery = z.object({
  category: z.enum(CATEGORIES).optional(),
  inactive: z.enum(['0', '1']).default('0'),
});
const ProductBody = z
  .object({
    category: z.enum(CATEGORIES),
    manufacturerId: optUuid,
    manufacturerName: name,
    typeId: optUuid,
    typeName: name,
    densityGsm: z.number().int().min(DENSITY_MIN).max(DENSITY_MAX).nullish().transform((v) => v ?? null),
  })
  .refine((v) => v.manufacturerId || v.manufacturerName, { path: ['manufacturer'], message: 'required' })
  .refine((v) => v.typeId || v.typeName, { path: ['type'], message: 'required' });
const ActiveBody = z.object({ active: z.boolean() });
const FormatBody = z.object({
  widthCm: sizeCm,
  lengthCm: sizeCm.nullish().transform((v) => v ?? null),
  sheetsPerPack: z.number().int().min(1).max(100_000).nullish().transform((v) => v ?? null),
});
const PriceBody = z.object({
  formatId: optUuid,
  basePrice: wholeSum,
  maxDiscount: wholeSum,
  minPrice: wholeSum.nullish().transform((v) => v ?? null),
  minQtyForDiscount: z
    .string()
    .trim()
    .transform((v) => v.replace(',', '.'))
    .nullish()
    .transform((v) => v || null),
  expectedEntryId: z.string().regex(/^\d{1,19}$/).nullish().transform((v) => v ?? null),
  reason: z.string().trim().max(300).nullish().transform((v) => v || null),
  // Цена с резкой (ВР-4): не передана — остаётся прежней; null — снять.
  cut: z
    .object({ basePrice: wholeSum, maxDiscount: wholeSum, minPrice: wholeSum.nullish().transform((v) => v ?? null) })
    .nullable()
    .optional(),
});
const MassBody = z
  .object({
    category: z.enum(CATEGORIES),
    manufacturerId: uuid.optional(),
    typeId: uuid.optional(),
    densityGsm: z.number().int().optional(),
    itemIds: z.array(uuid).min(1).max(2000).optional(),
    mode: z.enum(['percent', 'price']),
    value: z.union([z.string().regex(PERCENT_PATTERN), wholeSum]),
    expected: z.record(z.string(), z.string()).optional(),
    target: z.enum(['plain', 'cut']).default('plain'),
  })
  .refine((v) => (v.mode === 'percent' ? typeof v.value === 'string' && Number(v.value) >= -90 && Number(v.value) <= 1000 : typeof v.value === 'number' && v.value > 0), {
    path: ['value'],
    message: 'value',
  });

const CSV_TEXT = {
  ru: {
    headers: ['Категория', 'Производитель', 'Вид', 'Плотность, г/м²', 'Формат, см', 'Листов в пачке', 'Цена, сум', 'Единица'],
    labels: { roll_paper: 'Рулонная бумага', china_sheets: 'Листы из Китая', laminate: 'Ламинация' } as Record<Category, string>,
    units: { kg: 'за кг', pack: 'за пачку' },
  },
  'uz-Latn': {
    headers: ['Toifa', 'Ishlab chiqaruvchi', 'Turi', 'Zichligi, g/m²', 'Format, sm', 'Pachkadagi varaqlar', 'Narxi, soʻm', 'Birlik'],
    labels: { roll_paper: 'Rulonli qogʻoz', china_sheets: 'Xitoy varaqlari', laminate: 'Laminatsiya' } as Record<Category, string>,
    units: { kg: 'kg uchun', pack: 'pachka uchun' },
  },
};

/**
 * Каталог и цены. Смотрят все, у кого есть экран «Наличие» (ТЗ 1.1, разделы 6 и 8; резчик — нет).
 * Изменения — только владелец и главный менеджер («Себестоимость, цены, скидки»).
 */
@Controller('catalog')
@RequirePermission('stock.view')
export class CatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Get()
  list(@CurrentAuth() ctx: AuthContext, @Query() query: unknown) {
    const q = parseBody(ListQuery, query);
    return this.catalog.list(ctx, { category: q.category, includeInactive: q.inactive === '1' });
  }

  @Get('refs')
  refs() {
    return this.catalog.refs();
  }

  /** Прайс-лист для Excel на языке сотрудника (№95–96). */
  @Get('price-list.csv')
  async priceList(@CurrentAuth() ctx: AuthContext, @Res({ passthrough: true }) res: Response): Promise<string> {
    const text = CSV_TEXT[ctx.user.locale];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="mars-paper-price-list.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    return this.catalog.priceListCsv(ctx, text.headers, text.labels, text.units);
  }

  @Get(':id/history')
  @RequirePermission('prices.manage')
  history(@Param('id') id: string) {
    return this.catalog.history(id);
  }

  @Post('products')
  @RequirePermission('prices.manage')
  async create(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    return { id: await this.catalog.createProduct(ctx, parseBody(ProductBody, body), ip) };
  }

  @Put('products/:id/active')
  @RequirePermission('prices.manage')
  @HttpCode(204)
  async setActive(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    await this.catalog.setProductActive(ctx, id, parseBody(ActiveBody, body).active, ip);
  }

  @Post('products/:id/formats')
  @RequirePermission('prices.manage')
  async addFormat(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    return { id: await this.catalog.addFormat(ctx, id, parseBody(FormatBody, body), ip) };
  }

  @Put('products/:id/formats/:fid/active')
  @RequirePermission('prices.manage')
  @HttpCode(204)
  async setFormatActive(
    @CurrentAuth() ctx: AuthContext,
    @Param('id') id: string,
    @Param('fid') fid: string,
    @Body() body: unknown,
    @ClientIp() ip: string | null,
  ) {
    await this.catalog.setFormatActive(ctx, id, fid, parseBody(ActiveBody, body).active, ip);
  }

  @Post('products/:id/prices')
  @RequirePermission('prices.manage')
  async setPrice(@CurrentAuth() ctx: AuthContext, @Param('id') id: string, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(PriceBody, body);
    const entryId = await this.catalog.setPrice(
      ctx,
      id,
      b.formatId,
      { basePrice: b.basePrice, maxDiscount: b.maxDiscount, minPrice: b.minPrice, minQtyForDiscount: b.minQtyForDiscount },
      b.expectedEntryId,
      b.reason,
      ip,
      b.cut,
    );
    return { entryId };
  }

  @Post('mass-change/preview')
  @RequirePermission('prices.manage')
  @HttpCode(200)
  preview(@CurrentAuth() ctx: AuthContext, @Body() body: unknown) {
    const b = parseBody(MassBody, body);
    return this.catalog.massPreview(b, b.mode === "percent" ? { mode: "percent", value: String(b.value) } : { mode: "price", value: Number(b.value) }, ctx.user.locale, b.target);
  }

  @Post('mass-change/apply')
  @RequirePermission('prices.manage')
  @HttpCode(200)
  async apply(@CurrentAuth() ctx: AuthContext, @Body() body: unknown, @ClientIp() ip: string | null) {
    const b = parseBody(MassBody, body);
    const changed = await this.catalog.massApply(
      ctx,
      b,
      b.mode === 'percent' ? { mode: 'percent', value: String(b.value) } : { mode: 'price', value: Number(b.value) },
      b.expected ?? {},
      ip,
      b.target,
    );
    return { changed };
  }
}
