import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  applyPercent,
  hasCutPrice,
  type CutPriceTerms,
  hasDensity,
  hasPermission,
  managerFloor,
  normalizeName,
  priceOnFormat,
  priceTermsProblem,
  typeKindOf,
  type CatalogFormat,
  type CatalogProduct,
  type CatalogRefs,
  type Category,
  type MassChangeRow,
  type PriceHistoryEntry,
  type PriceInfo,
  type PriceTerms,
} from '@mars/shared';
import { and, eq, sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { AppError, Errors } from '../common/errors';
import type { Database } from '../db/client';
import { DB, PG_POOL } from '../db/db.tokens';
import type { Tx } from '../db/db.types';
import { manufacturers, materialTypes, priceBatches, priceEntries, productFormats, products } from '../db/schema';

const UUID = /^[0-9a-f-]{36}$/i;

export interface ProductInput {
  category: Category;
  manufacturerId: string | null;
  manufacturerName: string | null;
  typeId: string | null;
  typeName: string | null;
  densityGsm: number | null;
}

export interface FormatInput {
  widthCm: string;
  lengthCm: string | null;
  sheetsPerPack: number | null;
}

export interface MassFilter {
  category: Category;
  manufacturerId?: string;
  typeId?: string;
  densityGsm?: number;
  /** Конкретные позиции: id товара (цена за кг) или id формата (цена пачки). */
  itemIds?: string[];
}

export type MassMode = { mode: 'percent'; value: string } | { mode: 'price'; value: number };

const duplicate = (message: string, existingId?: string) =>
  new AppError(HttpStatus.CONFLICT, 'DUPLICATE', message, existingId ? { fields: { existingId } } : {});
export const priceConflict = () =>
  new AppError(HttpStatus.CONFLICT, 'CONFLICT', 'Цену уже изменил другой сотрудник. Обновите и проверьте.');

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === '23505' || e?.cause?.code === '23505';
}

/** Число из numeric (строка) в целые сумы. */
const money = (v: string | null): number | null => (v === null ? null : Number(v));
/** Размер «62.0» → «62», «62.5» → «62.5». */
const size = (v: string | null): string | null => (v === null ? null : String(Number(v)));

interface PriceRow {
  entry_id: string | number;
  base_price: string;
  max_discount: string;
  min_price: string | null;
  cut_price: string | null;
  cut_max_discount: string | null;
  cut_min_price: string | null;
  min_qty: string | null;
  since: Date;
  by_name: string | null;
}

/**
 * Каталог и цены (ТЗ 1.1, раздел 3.3; решения Ц4-1…Ц4-4).
 * - Смотрят все, у кого есть «Наличие» (резчик — нет). Максимальная скидка и минимальная цена
 *   видны тем, кто оформляет заказы; история цен — тем, кто меняет цены.
 * - Меняют каталог и цены только владелец и главный менеджер (раздел 8 ТЗ).
 */
@Injectable()
export class CatalogService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
  ) {}

  private sellerTerms(ctx: AuthContext): boolean {
    return hasPermission(ctx.user, 'orders.all') || hasPermission(ctx.user, 'orders.own');
  }

  private priceInfo(ctx: AuthContext, r: PriceRow | undefined): PriceInfo | null {
    if (!r || r.entry_id === null) return null;
    const terms = { basePrice: money(r.base_price)!, maxDiscount: money(r.max_discount)!, minPrice: money(r.min_price) };
    const seller = this.sellerTerms(ctx);
    return {
      entryId: String(r.entry_id),
      basePrice: terms.basePrice,
      maxDiscount: seller ? terms.maxDiscount : null,
      minPrice: seller ? terms.minPrice : null,
      minQtyForDiscount: seller ? size(r.min_qty) : null,
      managerFloor: seller ? managerFloor(terms) : null,
      since: r.since.toISOString(),
      by: hasPermission(ctx.user, 'prices.manage') ? r.by_name : null,
      cut:
        r.cut_price === null
          ? null
          : (() => {
              const c = { basePrice: money(r.cut_price)!, maxDiscount: money(r.cut_max_discount)!, minPrice: money(r.cut_min_price) };
              return { basePrice: c.basePrice, maxDiscount: seller ? c.maxDiscount : null, minPrice: seller ? c.minPrice : null, managerFloor: seller ? managerFloor(c) : null };
            })(),
    };
  }

  // ---------- Справочники ----------

  async refs(): Promise<CatalogRefs> {
    const [m, t] = await Promise.all([
      this.pool.query(`select id, name from manufacturers order by name`),
      this.pool.query(`select id, name, kind from material_types order by name`),
    ]);
    return {
      manufacturers: m.rows,
      paperTypes: t.rows.filter((r) => r.kind === 'paper').map(({ id, name }) => ({ id, name })),
      laminateTypes: t.rows.filter((r) => r.kind === 'laminate').map(({ id, name }) => ({ id, name })),
    };
  }

  /** Производитель или вид: выбранный из списка либо новый. Повтор названия не создаёт второй записи. */
  private async refId(
    tx: Tx,
    ctx: AuthContext,
    table: 'manufacturers' | 'material_types',
    id: string | null,
    name: string | null,
    kind?: 'paper' | 'laminate',
  ): Promise<string> {
    if (id) {
      if (!UUID.test(id)) throw Errors.badRequest('Неверная ссылка');
      const { rows } = await tx.execute<{ id: string }>(
        table === 'manufacturers'
          ? sql`select id from manufacturers where id = ${id}`
          : sql`select id from material_types where id = ${id} and kind = ${kind!}`,
      );
      if (!rows.length) throw Errors.badRequest('Неверная ссылка');
      return id;
    }
    const clean = name?.trim().replace(/\s+/g, ' ') ?? '';
    const norm = normalizeName(clean);
    if (!clean || !norm) throw Errors.badRequest('Укажите название');
    if (table === 'manufacturers') {
      await tx.insert(manufacturers).values({ name: clean, nameNorm: norm, createdBy: ctx.user.id }).onConflictDoNothing();
      const [r] = await tx.select({ id: manufacturers.id }).from(manufacturers).where(eq(manufacturers.nameNorm, norm));
      return r!.id;
    }
    await tx.insert(materialTypes).values({ kind: kind!, name: clean, nameNorm: norm, createdBy: ctx.user.id }).onConflictDoNothing();
    const [r] = await tx
      .select({ id: materialTypes.id })
      .from(materialTypes)
      .where(and(eq(materialTypes.kind, kind!), eq(materialTypes.nameNorm, norm)));
    return r!.id;
  }

  // ---------- Список ----------

  async list(ctx: AuthContext, opts: { category?: Category; includeInactive: boolean }): Promise<CatalogProduct[]> {
    const showInactive = opts.includeInactive && hasPermission(ctx.user, 'prices.manage');
    const { rows: prods } = await this.pool.query(
      `select p.id, p.category, p.density_gsm, p.active, m.id as m_id, m.name as m_name, t.id as t_id, t.name as t_name
         from products p
         join manufacturers m on m.id = p.manufacturer_id
         join material_types t on t.id = p.type_id
        where ($1::text is null or p.category = $1) and ($2 or p.active)
        order by p.category, m.name, t.name, p.density_gsm nulls first`,
      [opts.category ?? null, showInactive],
    );
    if (!prods.length) return [];
    const ids = prods.map((p) => p.id);
    const [formats, prices] = await Promise.all([
      this.pool.query(
        `select id, product_id, width_cm, length_cm, sheets_per_pack, active from product_formats
          where product_id = any($1::uuid[]) and ($2 or active)
          order by width_cm, length_cm nulls first, sheets_per_pack nulls first`,
        [ids, showInactive],
      ),
      this.pool.query<PriceRow & { product_id: string; format_id: string | null }>(
        `select distinct on (e.product_id, e.format_id)
                e.product_id, e.format_id, e.id as entry_id, e.base_price, e.max_discount, e.min_price,
                e.cut_price, e.cut_max_discount, e.cut_min_price,
                e.min_qty_for_discount as min_qty, e.created_at as since, u.full_name as by_name
           from price_entries e left join users u on u.id = e.created_by
          where e.product_id = any($1::uuid[])
          order by e.product_id, e.format_id, e.id desc`,
        [ids],
      ),
    ]);
    const priceOf = (productId: string, formatId: string | null) =>
      this.priceInfo(ctx, prices.rows.find((r) => r.product_id === productId && r.format_id === formatId));

    return prods.map((p) => ({
      id: p.id,
      category: p.category,
      manufacturer: { id: p.m_id, name: p.m_name },
      type: { id: p.t_id, name: p.t_name },
      densityGsm: p.density_gsm,
      active: p.active,
      price: priceOnFormat(p.category) ? null : priceOf(p.id, null),
      formats: formats.rows
        .filter((f) => f.product_id === p.id)
        .map(
          (f): CatalogFormat => ({
            id: f.id,
            widthCm: size(f.width_cm)!,
            lengthCm: size(f.length_cm),
            sheetsPerPack: f.sheets_per_pack,
            active: f.active,
            price: priceOnFormat(p.category) ? priceOf(p.id, f.id) : null,
          }),
        ),
    }));
  }

  // ---------- Товары и форматы ----------

  async createProduct(ctx: AuthContext, input: ProductInput, ip: string | null): Promise<string> {
    if (hasDensity(input.category) !== (input.densityGsm !== null)) {
      throw Errors.badRequest(hasDensity(input.category) ? 'Укажите плотность' : 'У ламинации плотность не указывается');
    }
    const kind = typeKindOf(input.category);
    try {
      return await this.db.transaction(async (tx) => {
        const manufacturerId = await this.refId(tx, ctx, 'manufacturers', input.manufacturerId, input.manufacturerName);
        const typeId = await this.refId(tx, ctx, 'material_types', input.typeId, input.typeName, kind);
        const [row] = await tx
          .insert(products)
          .values({ category: input.category, manufacturerId, typeId, densityGsm: input.densityGsm, createdBy: ctx.user.id })
          .returning({ id: products.id });
        await this.audit.write(tx, {
          actorId: ctx.user.id,
          action: 'catalog.product_created',
          objectType: 'product',
          objectId: row!.id,
          newValues: { category: input.category, manufacturerId, typeId, densityGsm: input.densityGsm },
          ip,
        });
        return row!.id;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        // Такой товар уже есть — даём его номер, чтобы открыть, а не создавать второй.
        const { rows } = await this.pool.query(
          `select p.id from products p
             left join manufacturers m on m.id = p.manufacturer_id
             left join material_types t on t.id = p.type_id
            where p.category = $1
              and (p.manufacturer_id = $2::uuid or m.name_norm = $3)
              and (p.type_id = $4::uuid or t.name_norm = $5)
              and coalesce(p.density_gsm, 0) = coalesce($6::int, 0)`,
          [
            input.category,
            input.manufacturerId,
            normalizeName(input.manufacturerName ?? ''),
            input.typeId,
            normalizeName(input.typeName ?? ''),
            input.densityGsm,
          ],
        );
        throw duplicate('Такой товар уже есть в каталоге', rows[0]?.id);
      }
      throw err;
    }
  }

  private async product(id: string) {
    if (!UUID.test(id)) throw Errors.notFound();
    const [p] = await this.db.select().from(products).where(eq(products.id, id));
    if (!p) throw Errors.notFound();
    return p;
  }

  /** Убрать из продажи или вернуть. Товар не удаляется: на него будут ссылаться приходы и заказы. */
  async setProductActive(ctx: AuthContext, id: string, active: boolean, ip: string | null): Promise<void> {
    const p = await this.product(id);
    if (p.active === active) return;
    await this.db.transaction(async (tx) => {
      await tx.update(products).set({ active, updatedAt: new Date() }).where(eq(products.id, id));
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'catalog.product_state',
        objectType: 'product',
        objectId: id,
        oldValues: { active: p.active },
        newValues: { active },
        ip,
      });
    });
  }

  async addFormat(ctx: AuthContext, productId: string, input: FormatInput, ip: string | null): Promise<string> {
    const p = await this.product(productId);
    const sheets = priceOnFormat(p.category as Category);
    if (sheets !== (input.lengthCm !== null && input.sheetsPerPack !== null)) {
      throw Errors.badRequest(sheets ? 'Укажите размер листа и число листов в пачке' : 'Для рулона указывается только ширина');
    }
    try {
      return await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(productFormats)
          .values({ productId, widthCm: input.widthCm, lengthCm: input.lengthCm, sheetsPerPack: input.sheetsPerPack, createdBy: ctx.user.id })
          .returning({ id: productFormats.id });
        await this.audit.write(tx, {
          actorId: ctx.user.id,
          action: 'catalog.format_added',
          objectType: 'product',
          objectId: productId,
          newValues: { formatId: row!.id, ...input },
          ip,
        });
        return row!.id;
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw duplicate('Такой формат у товара уже есть');
      throw err;
    }
  }

  async setFormatActive(ctx: AuthContext, productId: string, formatId: string, active: boolean, ip: string | null): Promise<void> {
    if (!UUID.test(formatId)) throw Errors.notFound();
    const [f] = await this.db
      .select()
      .from(productFormats)
      .where(and(eq(productFormats.id, formatId), eq(productFormats.productId, productId)));
    if (!f) throw Errors.notFound();
    if (f.active === active) return;
    await this.db.transaction(async (tx) => {
      await tx.update(productFormats).set({ active }).where(eq(productFormats.id, formatId));
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'catalog.format_state',
        objectType: 'product',
        objectId: productId,
        oldValues: { formatId, active: f.active },
        newValues: { formatId, active },
        ip,
      });
    });
  }

  // ---------- Цены ----------

  /** Позиция цены: товар (цена за кг) или формат пачки (листы из Китая). */
  private async priceItem(productId: string, formatId: string | null) {
    const p = await this.product(productId);
    const onFormat = priceOnFormat(p.category as Category);
    if (onFormat !== (formatId !== null)) {
      throw Errors.badRequest(onFormat ? 'Цена листов из Китая задаётся на пачку формата' : 'Цена задаётся на товар, ширина на цену не влияет');
    }
    if (formatId) {
      if (!UUID.test(formatId)) throw Errors.notFound();
      const [f] = await this.db
        .select({ id: productFormats.id })
        .from(productFormats)
        .where(and(eq(productFormats.id, formatId), eq(productFormats.productId, productId)));
      if (!f) throw Errors.notFound();
    }
    return p;
  }

  /** Последняя цена позиции под блокировкой товара: два руководителя не перезапишут цену друг друга. */
  private async lockCurrent(tx: Tx, productId: string, formatId: string | null) {
    await tx.execute(sql`select id from products where id = ${productId} for update`);
    const { rows } = await tx.execute<{ id: string | number; base_price: string; max_discount: string; min_price: string | null; min_qty: string | null; cut_price: string | null; cut_max_discount: string | null; cut_min_price: string | null }>(
      sql`select id, base_price, max_discount, min_price, min_qty_for_discount as min_qty, cut_price, cut_max_discount, cut_min_price from price_entries
           where product_id = ${productId} and format_id is not distinct from ${formatId}
           order by id desc limit 1`,
    );
    return rows[0];
  }

  /**
   * Новая цена позиции. Действует сразу (цены с будущей датой отложены, ТЗ 1.1, раздел 9).
   * expectedEntryId — цена, которую сотрудник видел на экране: если её уже сменили, сохранения не будет.
   */
  async setPrice(
    ctx: AuthContext,
    productId: string,
    formatId: string | null,
    terms: PriceTerms,
    expectedEntryId: string | null,
    reason: string | null,
    ip: string | null,
    /** Цена с резкой (ВР-4): undefined — оставить прежнюю, null — снять. */
    cut?: CutPriceTerms | null,
  ): Promise<string> {
    const product = await this.priceItem(productId, formatId);
    const problem = priceTermsProblem(terms);
    if (problem) throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Проверьте цену', { fields: { price: problem } });
    if (cut && !hasCutPrice(product.category as Category)) throw Errors.badRequest('Цена с резкой — только для рулонной бумаги');
    if (cut) {
      const cutProblem = priceTermsProblem({ ...cut, minQtyForDiscount: null });
      if (cutProblem) throw new AppError(HttpStatus.BAD_REQUEST, 'VALIDATION', 'Проверьте цену с резкой', { fields: { cutPrice: cutProblem } });
    }
    return this.db.transaction(async (tx) => {
      const current = await this.lockCurrent(tx, productId, formatId);
      if ((current ? String(current.id) : null) !== expectedEntryId) throw priceConflict();
      const keepCut = cut === undefined && current ? { basePrice: money(current.cut_price), maxDiscount: money(current.cut_max_discount), minPrice: money(current.cut_min_price) } : null;
      const nextCut = cut === undefined ? (keepCut && keepCut.basePrice !== null ? (keepCut as CutPriceTerms) : null) : cut;
      const [row] = await tx
        .insert(priceEntries)
        .values({
          productId,
          formatId,
          basePrice: String(terms.basePrice),
          maxDiscount: String(terms.maxDiscount),
          minPrice: terms.minPrice === null ? null : String(terms.minPrice),
          minQtyForDiscount: terms.minQtyForDiscount,
          cutPrice: nextCut ? String(nextCut.basePrice) : null,
          cutMaxDiscount: nextCut ? String(nextCut.maxDiscount) : null,
          cutMinPrice: nextCut && nextCut.minPrice !== null ? String(nextCut.minPrice) : null,
          reason: reason?.trim() || null,
          createdBy: ctx.user.id,
        })
        .returning({ id: priceEntries.id });
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'catalog.price_set',
        objectType: 'product',
        objectId: productId,
        oldValues: current
          ? {
              ...(formatId ? { formatId } : {}),
              basePrice: money(current.base_price),
              maxDiscount: money(current.max_discount),
              minPrice: money(current.min_price),
              minQtyForDiscount: size(current.min_qty),
              cut: current.cut_price === null ? null : { basePrice: money(current.cut_price), maxDiscount: money(current.cut_max_discount), minPrice: money(current.cut_min_price) },
            }
          : undefined,
        newValues: { ...(formatId ? { formatId } : {}), ...terms, cut: nextCut },
        reason: reason?.trim() || undefined,
        ip,
      });
      return String(row!.id);
    });
  }

  async history(productId: string): Promise<PriceHistoryEntry[]> {
    await this.product(productId);
    const { rows } = await this.pool.query(
      `select e.id, e.created_at, u.full_name as by_name, e.format_id, e.base_price, e.max_discount, e.min_price,
              e.cut_price, e.cut_max_discount, e.cut_min_price, e.min_qty_for_discount as min_qty, e.reason, e.batch_id
         from price_entries e left join users u on u.id = e.created_by
        where e.product_id = $1 order by e.id desc limit 200`,
      [productId],
    );
    return rows.map((r) => ({
      id: String(r.id),
      at: r.created_at.toISOString(),
      by: r.by_name,
      formatId: r.format_id,
      basePrice: money(r.base_price)!,
      maxDiscount: money(r.max_discount)!,
      minPrice: money(r.min_price),
      minQtyForDiscount: size(r.min_qty),
      reason: r.reason,
      massChange: r.batch_id !== null,
      cutPrice: money(r.cut_price),
      cutMaxDiscount: money(r.cut_max_discount),
      cutMinPrice: money(r.cut_min_price),
    }));
  }

  // ---------- Массовое изменение (№147) ----------

  /** Позиции с ценой, попавшие под выбор, и их новые цены. Ничего не меняет. */
  async massPreview(filter: MassFilter, change: MassMode, locale: "ru" | "uz-Latn" = "ru", target: 'plain' | 'cut' = 'plain'): Promise<MassChangeRow[]> {
    const u = locale === "ru" ? { gsm: "г/м²", cm: "см", sh: "л." } : { gsm: "g/m²", cm: "sm", sh: "var." };
    const { rows } = await this.pool.query(
      `select distinct on (e.product_id, e.format_id)
              e.product_id, e.format_id, e.id as entry_id, e.base_price, e.max_discount, e.min_price,
              e.cut_price, e.cut_max_discount, e.cut_min_price,
              p.category, p.density_gsm, m.name as m_name, t.name as t_name,
              f.width_cm, f.length_cm, f.sheets_per_pack
         from price_entries e
         join products p on p.id = e.product_id and p.active
         join manufacturers m on m.id = p.manufacturer_id
         join material_types t on t.id = p.type_id
         left join product_formats f on f.id = e.format_id
        where p.category = $1
          and ($2::uuid is null or p.manufacturer_id = $2)
          and ($3::uuid is null or p.type_id = $3)
          and ($4::int is null or p.density_gsm = $4)
          and ($5::uuid[] is null or coalesce(e.format_id, e.product_id) = any($5::uuid[]))
          and (e.format_id is null or f.active)
        order by e.product_id, e.format_id, e.id desc`,
      [filter.category, filter.manufacturerId ?? null, filter.typeId ?? null, filter.densityGsm ?? null, filter.itemIds ?? null],
    );
    return rows
      // Цена с резкой меняется только там, где она уже задана (ВР-4).
      .filter((r) => target === 'plain' || r.cut_price !== null)
      .map((r): MassChangeRow => {
        const oldPrice = target === 'cut' ? money(r.cut_price)! : money(r.base_price)!;
        const newPrice = change.mode === 'percent' ? applyPercent(oldPrice, change.value) : change.value;
        const label = [r.m_name, r.t_name, r.density_gsm ? `${r.density_gsm} ${u.gsm}` : null, r.format_id ? `${size(r.width_cm)}×${size(r.length_cm)} ${u.cm}, ${r.sheets_per_pack} ${u.sh}` : null]
          .filter(Boolean)
          .join(' · ');
        return {
          productId: r.product_id,
          formatId: r.format_id,
          label,
          entryId: String(r.entry_id),
          oldPrice,
          newPrice,
          problem: priceTermsProblem({
            basePrice: newPrice,
            maxDiscount: target === 'cut' ? money(r.cut_max_discount)! : money(r.max_discount)!,
            minPrice: target === 'cut' ? money(r.cut_min_price) : money(r.min_price),
            minQtyForDiscount: null,
          }),
        };
      })
      .sort((a, b) => a.label.localeCompare(b.label, 'ru'));
  }

  /**
   * Применение после просмотра. Меняются только строки без нарушений. Если с момента просмотра
   * хоть одну цену изменили — ничего не меняется (CONFLICT), нужно посмотреть заново.
   */
  async massApply(
    ctx: AuthContext,
    filter: MassFilter,
    change: MassMode,
    expected: Record<string, string>,
    ip: string | null,
    target: 'plain' | 'cut' = 'plain',
  ): Promise<number> {
    const preview = (await this.massPreview(filter, change, 'ru', target)).filter((r) => r.problem === null && r.newPrice !== r.oldPrice);
    if (preview.length === 0) throw Errors.badRequest('Нет цен для изменения');
    return this.db.transaction(async (tx) => {
      const [batch] = await tx
        .insert(priceBatches)
        .values({ mode: change.mode, value: String(change.value), filter: { ...filter }, rows: preview.length, createdBy: ctx.user.id })
        .returning({ id: priceBatches.id });
      for (const r of preview) {
        const key = r.formatId ?? r.productId;
        const current = await this.lockCurrent(tx, r.productId, r.formatId);
        if (!current || String(current.id) !== r.entryId || expected[key] !== r.entryId) throw priceConflict();
        await tx.insert(priceEntries).values({
          productId: r.productId,
          formatId: r.formatId,
          basePrice: target === 'cut' ? current.base_price : String(r.newPrice),
          maxDiscount: current.max_discount,
          minPrice: current.min_price,
          minQtyForDiscount: current.min_qty,
          cutPrice: target === 'cut' ? String(r.newPrice) : current.cut_price,
          cutMaxDiscount: current.cut_max_discount,
          cutMinPrice: current.cut_min_price,
          batchId: batch!.id,
          createdBy: ctx.user.id,
        });
      }
      await this.audit.write(tx, {
        actorId: ctx.user.id,
        action: 'catalog.price_mass_changed',
        objectType: 'product',
        objectId: preview[0]!.productId,
        newValues: {
          batchId: batch!.id,
          mode: change.mode,
          value: change.value,
          target,
          rows: preview.map((r) => ({ label: r.label, old: r.oldPrice, new: r.newPrice })),
        },
        ip,
      });
      return preview.length;
    });
  }

  // ---------- Прайс-лист (№95–96) ----------

  /** Прайс-лист для Excel: CSV с разделителем «;» и BOM — Excel открывает его с кириллицей. */
  async priceListCsv(ctx: AuthContext, headers: string[], labels: Record<Category, string>, units: Record<'kg' | 'pack', string>): Promise<string> {
    const list = await this.list(ctx, { includeInactive: false });
    const esc = (v: string | number | null) => {
      const s = v === null ? '' : String(v);
      return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [headers.map(esc).join(';')];
    for (const p of list) {
      const base = [labels[p.category], p.manufacturer.name, p.type.name, p.densityGsm];
      if (priceOnFormat(p.category)) {
        for (const f of p.formats.filter((x) => x.price)) {
          lines.push([...base, `${f.widthCm}×${f.lengthCm}`, f.sheetsPerPack, f.price!.basePrice, units.pack].map(esc).join(';'));
        }
      } else if (p.price) {
        lines.push([...base, p.formats.map((f) => f.widthCm).join(', '), null, p.price.basePrice, units.kg].map(esc).join(';'));
      }
    }
    return `﻿${lines.join('\r\n')}\r\n`;
  }
}
