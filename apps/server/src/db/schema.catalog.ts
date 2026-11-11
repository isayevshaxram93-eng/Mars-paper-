import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from './schema';

// ======================= Каталог и цены (Шаг 4) =======================
// ТЗ 1.1, раздел 3.3; ТЗ 01, разделы 6 и 15; решения Ц4-1…Ц4-4 (docs/12).
// Товары и форматы не удаляются: ошибочные убираются из продажи (active = false),
// чтобы будущие заказы, приходы и рулоны сохраняли ссылку на них.

/** Производители (GAMA и др.). Название не переводится (№38). Дубли по названию запрещены. */
export const manufacturers = pgTable(
  'manufacturers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    nameNorm: text('name_norm').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by').references(() => users.id),
  },
  (t) => [
    uniqueIndex('manufacturers_name_key').on(t.nameNorm),
    check('manufacturers_name_check', sql`length(btrim(${t.name})) between 1 and 100 and length(${t.nameNorm}) > 0`),
  ],
);

/** Виды бумаги (FBB, крафт, лайнер…) и виды ламинации (глянец, матовая…) — Ц4-4. */
export const materialTypes = pgTable(
  'material_types',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    nameNorm: text('name_norm').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by').references(() => users.id),
  },
  (t) => [
    uniqueIndex('material_types_name_key').on(t.kind, t.nameNorm),
    check('material_types_kind_check', sql`${t.kind} in ('paper', 'laminate')`),
    check('material_types_name_check', sql`length(btrim(${t.name})) between 1 and 100 and length(${t.nameNorm}) > 0`),
  ],
);

/**
 * Товар — ценовая группа «производитель + вид + плотность» (№15). У ламинации плотности нет (Ц4-4).
 * Один товар в категории не повторяется: это проверяет сама база.
 */
export const products = pgTable(
  'products',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    category: text('category').notNull(),
    manufacturerId: uuid('manufacturer_id')
      .notNull()
      .references(() => manufacturers.id),
    typeId: uuid('type_id')
      .notNull()
      .references(() => materialTypes.id),
    densityGsm: integer('density_gsm'),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by').references(() => users.id),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('products_identity_key').on(t.category, t.manufacturerId, t.typeId, sql`coalesce(${t.densityGsm}, 0)`),
    check('products_category_check', sql`${t.category} in ('roll_paper', 'china_sheets', 'laminate')`),
    check(
      'products_density_check',
      sql`(${t.category} = 'laminate' and ${t.densityGsm} is null)
       or (${t.category} <> 'laminate' and ${t.densityGsm} between 10 and 2000)`,
    ),
  ],
);

/**
 * Формат: ширина рулона (рулоны, ламинация) или размер листа и листов в пачке (листы из Китая, Ц4-3).
 * Размеры — в см с точностью 0,1.
 */
export const productFormats = pgTable(
  'product_formats',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id),
    widthCm: numeric('width_cm', { precision: 6, scale: 1 }).notNull(),
    lengthCm: numeric('length_cm', { precision: 6, scale: 1 }),
    sheetsPerPack: integer('sheets_per_pack'),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by').references(() => users.id),
  },
  (t) => [
    uniqueIndex('product_formats_key').on(
      t.productId,
      t.widthCm,
      sql`coalesce(${t.lengthCm}, 0)`,
      sql`coalesce(${t.sheetsPerPack}, 0)`,
    ),
    check('product_formats_width_check', sql`${t.widthCm} between 1 and 1000`),
    check('product_formats_length_check', sql`${t.lengthCm} is null or ${t.lengthCm} between 1 and 1000`),
    check('product_formats_pack_check', sql`${t.sheetsPerPack} is null or ${t.sheetsPerPack} between 1 and 100000`),
    check('product_formats_shape_check', sql`(${t.lengthCm} is null) = (${t.sheetsPerPack} is null)`),
  ],
);

/** Массовое изменение цен (№147): что выбрали, как меняли, кто и когда. */
export const priceBatches = pgTable('price_batches', {
  id: uuid('id').primaryKey().defaultRandom(),
  mode: text('mode').notNull(),
  value: text('value').notNull(),
  filter: jsonb('filter').$type<Record<string, unknown>>().notNull(),
  rows: integer('rows').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid('created_by').references(() => users.id),
});

/**
 * Цены — история только на добавление (№13, №94, №146). Действующая цена — последняя запись.
 * Цена за кг — на товар (format_id пусто); цена пачки листов из Китая — на формат (Ц4-3).
 * Валюта на Этапе 1 — только сумы, цены — целые суммы (Ц4-2). Отрицательных цен нет.
 */
export const priceEntries = pgTable(
  'price_entries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id),
    formatId: uuid('format_id').references(() => productFormats.id),
    currency: text('currency').notNull().default('UZS'),
    basePrice: numeric('base_price', { precision: 14, scale: 2 }).notNull(),
    maxDiscount: numeric('max_discount', { precision: 14, scale: 2 }).notNull().default('0'),
    minPrice: numeric('min_price', { precision: 14, scale: 2 }),
    minQtyForDiscount: numeric('min_qty_for_discount', { precision: 12, scale: 1 }),
    reason: text('reason'),
    batchId: uuid('batch_id').references(() => priceBatches.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by').references(() => users.id),
    /** Цена с резкой (ВР-4, docs/20): своя цена, скидка и минимум; null — не задана, листы не продаются. */
    cutPrice: numeric('cut_price', { precision: 14, scale: 2 }),
    cutMaxDiscount: numeric('cut_max_discount', { precision: 14, scale: 2 }),
    cutMinPrice: numeric('cut_min_price', { precision: 14, scale: 2 }),
  },
  (t) => [
    check(
      'price_entries_cut_check',
      sql`(${t.cutPrice} is null and ${t.cutMaxDiscount} is null and ${t.cutMinPrice} is null)
       or (${t.cutPrice} > 0 and ${t.cutPrice} = trunc(${t.cutPrice}) and ${t.cutMaxDiscount} is not null
           and ${t.cutMaxDiscount} >= 0 and ${t.cutMaxDiscount} = trunc(${t.cutMaxDiscount}) and ${t.cutMaxDiscount} < ${t.cutPrice}
           and (${t.cutMinPrice} is null or (${t.cutMinPrice} > 0 and ${t.cutMinPrice} = trunc(${t.cutMinPrice}) and ${t.cutMinPrice} <= ${t.cutPrice})))`,
    ),
    index('price_entries_item_idx').on(t.productId, t.formatId, t.id),
    check('price_entries_currency_check', sql`${t.currency} = 'UZS'`),
    check(
      'price_entries_whole_check',
      sql`${t.basePrice} = trunc(${t.basePrice}) and ${t.maxDiscount} = trunc(${t.maxDiscount})
       and (${t.minPrice} is null or ${t.minPrice} = trunc(${t.minPrice}))`,
    ),
    check('price_entries_base_check', sql`${t.basePrice} > 0`),
    check('price_entries_discount_check', sql`${t.maxDiscount} >= 0 and ${t.maxDiscount} < ${t.basePrice}`),
    check('price_entries_min_check', sql`${t.minPrice} is null or (${t.minPrice} > 0 and ${t.minPrice} <= ${t.basePrice})`),
    check('price_entries_min_qty_check', sql`${t.minQtyForDiscount} is null or ${t.minQtyForDiscount} > 0`),
  ],
);
