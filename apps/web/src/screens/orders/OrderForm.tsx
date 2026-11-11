import {
  CATEGORIES,
  DEFAULT_RESERVE_DAYS,
  ORDER_RESERVE_DAYS,
  hasPermission,
  kgToTenths,
  maxSheetsForTenths,
  payableSheetsKgText,
  reserveTenths,
  tenthsToKg,
  sheetsWeightKg,
  sheetsWeightRaw,
  sumSheets,
  sumByCount,
  sumByWeight,
  type CatalogProduct,
  type Category,
  type LineKind,
  type Me,
  type OrderView,
  type PriceInfo,
  type StockRow,
  type UnitChip,
} from '@mars/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type LineBody } from '../../api';
import { Icon } from '../../icons';
import { ErrorNote, Field } from '../../ui';
import { productLabel } from '../catalog/CatalogScreen';
import { fmtKg } from '../stock/StockTab';
import { Money, fmtSum, fmtWeight, newKey } from './parts';

interface Draft {
  key: string;
  /** Позиция существующего заказа: цена в ней сохраняется (№94). */
  id: string | null;
  category: Category;
  kind: LineKind;
  productId: string;
  formatId: string;
  mode: 'count' | 'pick';
  count: string;
  unitIds: string[];
  width: string;
  length: string;
  sheets: string;
  discount: string;
  /** Готовые партии склада, целиком (Л-8). */
  batchIds: string[];
  /** Целый рулон с резкой на листы (решение 5). */
  cut: boolean;
}

const blank = (category: Category = 'roll_paper'): Draft => ({
  key: newKey(),
  id: null,
  category,
  kind: category === 'china_sheets' ? 'packs' : 'rolls',
  productId: '',
  formatId: '',
  mode: 'count',
  count: '1',
  unitIds: [],
  width: '',
  length: '',
  sheets: '',
  discount: '',
  batchIds: [],
  cut: false,
});

const int = (v: string) => (/^\d{1,9}$/.test(v.replace(/\s/g, '')) ? Number(v.replace(/\s/g, '')) : null);
const size = (v: string) => {
  const s = v.trim().replace(',', '.');
  return /^\d{1,4}(\.\d)?$/.test(s) && Number(s) >= 1 ? s : null;
};

/** Позиция заказа, посчитанная по каталогу и наличию — то же правило, что на сервере. */
interface Calc {
  product?: CatalogProduct;
  price: PriceInfo | null;
  row?: StockRow;
  weightKg: string | null;
  /** Вес листов к оплате — целые кг (ВР-2). */
  payableKg: string | null;
  approx: boolean;
  unitPrice: number | null;
  sum: number | null;
  needsApproval: boolean;
  problem: string | null;
  available: string | null;
  /** Нехватка бумаги под листы: свободно, нужно и сколько листов можно изготовить из свободной бумаги. */
  shortage: { freeKg: string; needKg: string; maxSheets: number } | null;
}

function calc(d: Draft, products: CatalogProduct[], rows: StockRow[], own: Set<string>, t: (k: string, o?: Record<string, unknown>) => string): Calc {
  const product = products.find((p) => p.id === d.productId);
  const format = product?.formats.find((f) => f.id === d.formatId);
  const base = (d.category === 'china_sheets' ? format?.price : product?.price) ?? null;
  // Листы и рулон с резкой — по цене с резкой со своими скидкой и минимумом (ВР-4).
  const withCut = d.category === 'roll_paper' && (d.kind === 'sheets' || (d.kind === 'rolls' && d.cut));
  const price: PriceInfo | null = base && withCut ? (base.cut ? { ...base, ...base.cut } : null) : base;
  const row = rows.find((r) => r.productId === d.productId && r.formatId === d.formatId);
  const out: Calc = { product, price, row, weightKg: null, payableKg: null, approx: false, unitPrice: null, sum: null, needsApproval: false, problem: null, available: null, shortage: null };
  if (!product || !format) return out;
  if (!price) return { ...out, problem: base && withCut ? t('orders.form.noCutPrice') : t('orders.form.noPrice') };
  const discount = d.discount.trim() ? int(d.discount) : 0;
  if (discount === null || discount >= price.basePrice) return { ...out, problem: t('orders.form.badDiscount') };
  out.unitPrice = price.basePrice - discount;
  const free = (row?.units ?? []).filter((u) => u.state === 'free' || own.has(u.id));
  let qty: string | null = null;
  if (d.kind === 'sheets') {
    const w = size(d.width);
    const l = size(d.length);
    const n = int(d.sheets);
    out.available = row?.availableForSheetsKg ?? '0';
    if (w && l && n && product.densityGsm) {
      if (Math.min(Number(w), Number(l)) > Number(format.widthCm)) return { ...out, problem: t('orders.form.tooWide', { cm: format.widthCm }) };
      out.weightKg = sheetsWeightKg(w, l, product.densityGsm, n);
      // ВР-2: сумма — расчётный вес в целых кг × цена с резкой, тот же расчёт, что на сервере.
      out.payableKg = payableSheetsKgText(sheetsWeightRaw(w, l, product.densityGsm, n));
      out.sum = sumSheets(sheetsWeightRaw(w, l, product.densityGsm, n), out.unitPrice);
      qty = String(Math.round(Number(out.weightKg) * 10) / 10);
    }
  } else {
    out.available = String(free.length);
    const picked = d.mode === 'pick' ? free.filter((u) => d.unitIds.includes(u.id)) : free.slice(0, int(d.count) ?? 0);
    if (d.mode === 'count' && (int(d.count) ?? 0) > free.length) return { ...out, problem: t('orders.form.onlyN', { count: free.length }) };
    const tenths = picked.reduce((s, u) => s + Math.round(Number(u.weightKg) * 10), 0);
    out.approx = d.mode === 'count';
    if (picked.length) {
      out.weightKg = (tenths / 10).toFixed(1);
      out.sum = d.kind === 'packs' ? sumByCount(picked.length, out.unitPrice) : sumByWeight(out.weightKg, out.unitPrice);
      qty = d.kind === 'packs' ? String(picked.length) : out.weightKg;
    }
  }
  const maxDiscount = price.maxDiscount ?? 0;
  const belowQty = discount > 0 && price.minQtyForDiscount !== null && qty !== null && Number(qty) < Number(price.minQtyForDiscount);
  out.needsApproval = discount > maxDiscount || (price.minPrice !== null && out.unitPrice < price.minPrice) || belowQty;
  return out;
}

const withCutLabel = (d: Draft) => d.category === 'roll_paper' && (d.kind === 'sheets' || (d.kind === 'rolls' && d.cut));

/** Выбор рулонов на строке рулонов (DESIGN.md: выбранный отрезок — сплошной бордовый). */
function PickStrip({ units, picked, own, onToggle }: { units: UnitChip[]; picked: string[]; own: Set<string>; onToggle: (id: string) => void }) {
  const { t } = useTranslation();
  return (
    <div className="rolls pick" role="group" aria-label={t('orders.form.pickRolls')}>
      {units.map((u) => {
        const free = u.state === 'free' || own.has(u.id);
        const on = picked.includes(u.id);
        return (
          <button
            key={u.id}
            type="button"
            className={`seg${on ? ' picked' : u.state === 'reserved' && !own.has(u.id) ? ' res' : u.state === 'cutting' ? ' cut' : ''}`}
            style={{ flexGrow: Math.max(Number(u.weightKg), 1) }}
            disabled={!free}
            aria-pressed={on}
            aria-label={`${u.number}, ${fmtKg(u.weightKg)} ${t('stock.kg')}, ${on ? t('orders.form.picked') : t(`stock.states.${free ? 'free' : u.state}`)}`}
            title={`${u.number} · ${fmtKg(u.weightKg)} ${t('stock.kg')}`}
            onClick={() => onToggle(u.id)}
          >
            <span>{fmtKg(u.weightKg)}</span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * Готовые листы на складе (Л-8): программа сама предлагает подходящие партии. Партия продаётся
 * только целиком; можно взять несколько; недостающее режется в том же заказе.
 */
function BatchOffer({ d, set }: { d: Draft; set: (patch: Partial<Draft>) => void }) {
  const { t } = useTranslation();
  const w = size(d.width);
  const l = size(d.length);
  const q = useQuery({
    queryKey: ['batchOffer', d.productId, w, l],
    queryFn: ({ signal }) => api.sheetBatches(signal, { productId: d.productId, w: w!, l: l! }),
    enabled: Boolean(d.productId && w && l),
  });
  const list = q.data ?? [];
  useEffect(() => {
    // Свои партии изменяемого заказа в списке свободных не видны — их не трогаем.
    if (!q.data || d.id) return;
    const ids = d.batchIds.filter((id) => q.data.some((b) => b.id === id));
    if (ids.length !== d.batchIds.length) set({ batchIds: ids });
  }, [q.data, d.batchIds, set]);
  if (!list.length) return null;
  const picked = list.filter((b) => d.batchIds.includes(b.id)).reduce((x, b) => x + b.sheets, 0);
  const want = int(d.sheets) ?? 0;
  return (
    <div className="batch-offer">
      <p className="lbl">
        <Icon name="info" />
        {t('orders.form.batchesLead')}
      </p>
      {list.map((b) => (
        <label key={b.id} className="check">
          <input
            type="checkbox"
            checked={d.batchIds.includes(b.id)}
            onChange={(e) => set({ batchIds: e.target.checked ? [...d.batchIds, b.id] : d.batchIds.filter((x) => x !== b.id) })}
          />
          <span>
            {t('orders.form.batchLine', { number: b.number, n: fmtSum(b.sheets) })}
          </span>
        </label>
      ))}
      {picked > 0 && picked > want && (
        <p className="warn">
          <Icon name="alert" />
          {t('orders.form.batchTooMany', { n: fmtSum(picked) })}
          <button type="button" className="btn quiet sm" onClick={() => set({ sheets: String(picked) })}>
            {t('orders.form.batchTakeAll', { n: fmtSum(picked) })}
          </button>
        </p>
      )}
      {picked > 0 && picked <= want && <p className="muted small">{t('orders.form.batchSplit', { stock: fmtSum(picked), cut: fmtSum(want - picked) })}</p>}
    </div>
  );
}

function LineEditor({
  d,
  n,
  c,
  products,
  own,
  manager,
  set,
  remove,
}: {
  d: Draft;
  n: number;
  c: Calc;
  products: CatalogProduct[];
  own: Set<string>;
  manager: boolean;
  set: (patch: Partial<Draft>) => void;
  remove?: () => void;
}) {
  const { t } = useTranslation();
  const inCat = products.filter((p) => p.category === d.category && p.active);
  const product = c.product;
  const unit = d.category === 'china_sheets' ? t('orders.perPack') : t('orders.perKg');
  const units = c.row?.units ?? [];
  const kindLabel = d.kind === 'sheets' ? t('orders.kinds.sheets') : d.kind === 'packs' ? t('orders.kinds.packs') : t('orders.kinds.rolls');
  return (
    <fieldset className="oline">
      <legend className="oline-h">
        <b>
          {n} · {kindLabel}
        </b>
        {product && <span className="muted small">{productLabel(product, t('catalog.gsm'))}</span>}
      </legend>
      {remove && (
        <button type="button" className="btn sm danger oline-x" onClick={remove}>
          {t('orders.form.remove')}
        </button>
      )}
      <div className="seg-ctl wrap" role="group" aria-label={t('catalog.form.category')}>
        {CATEGORIES.map((cat) => (
          <button key={cat} type="button" aria-pressed={d.category === cat} onClick={() => set({ ...blank(cat), key: d.key, id: null })}>
            {t(`catalog.categories.${cat}`)}
          </button>
        ))}
      </div>
      {d.category === 'roll_paper' && (
        <div className="seg-ctl" role="group" aria-label={t('orders.form.howSold')}>
          {(['rolls', 'sheets'] as const).map((k) => (
            <button key={k} type="button" aria-pressed={d.kind === k} onClick={() => set({ kind: k, id: null, unitIds: [] })}>
              {t(`orders.kinds.${k}`)}
            </button>
          ))}
        </div>
      )}
      <div className="grid2">
        <Field label={t('orders.form.product')}>
          {(id) => (
            <div className="inp">
              <select id={id} value={d.productId} onChange={(e) => set({ productId: e.target.value, formatId: '', unitIds: [], id: null })}>
                <option value="">{t('orders.form.pick')}</option>
                {inCat.map((p) => (
                  <option key={p.id} value={p.id}>
                    {productLabel(p, t('catalog.gsm'))}
                  </option>
                ))}
              </select>
            </div>
          )}
        </Field>
        <Field label={d.kind === 'sheets' ? t('orders.form.rollFormat') : t('orders.form.format')}>
          {(id) => (
            <div className="inp">
              <select id={id} value={d.formatId} disabled={!product} onChange={(e) => set({ formatId: e.target.value, unitIds: [], id: null })}>
                <option value="">{t('orders.form.pick')}</option>
                {product?.formats
                  .filter((f) => f.active)
                  .map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.lengthCm ? `${f.widthCm}×${f.lengthCm} ${t('catalog.cm')}, ${t('catalog.sheetsInPack', { count: f.sheetsPerPack })}` : `${f.widthCm} ${t('catalog.cm')}`}
                    </option>
                  ))}
              </select>
            </div>
          )}
        </Field>
      </div>

      {d.kind === 'sheets' ? (
        <div className="grid3">
          <Field label={t('orders.form.sheetW')}>
            {(id) => (
              <div className="inp">
                <input id={id} className="wu" inputMode="decimal" value={d.width} onChange={(e) => set({ width: e.target.value })} />
                <span className="u">{t('catalog.cm')}</span>
              </div>
            )}
          </Field>
          <Field label={t('orders.form.sheetL')}>
            {(id) => (
              <div className="inp">
                <input id={id} className="wu" inputMode="decimal" value={d.length} onChange={(e) => set({ length: e.target.value })} />
                <span className="u">{t('catalog.cm')}</span>
              </div>
            )}
          </Field>
          <Field label={t('orders.form.sheets')}>
            {(id) => (
              <div className="inp">
                <input id={id} className="wu" inputMode="numeric" value={d.sheets} onChange={(e) => set({ sheets: e.target.value })} />
                <span className="u">{t('orders.sheetsUnit')}</span>
              </div>
            )}
          </Field>
          <BatchOffer d={d} set={set} />
        </div>
      ) : (
        d.formatId && (
          <div className="stack-sm">
            <div className="seg-ctl" role="group" aria-label={t('orders.form.howPick')}>
              <button type="button" aria-pressed={d.mode === 'count'} onClick={() => set({ mode: 'count', unitIds: [] })}>
                {t('orders.form.byCount')}
              </button>
              <button type="button" aria-pressed={d.mode === 'pick'} onClick={() => set({ mode: 'pick' })}>
                {d.kind === 'packs' ? t('orders.form.pickPacks') : t('orders.form.pickRolls')}
              </button>
            </div>
            {d.kind === 'rolls' && d.category === 'roll_paper' && (
              <label className="check">
                <input type="checkbox" checked={d.cut} onChange={(e) => set({ cut: e.target.checked })} />
                <span>{t('orders.form.cutRoll')}</span>
              </label>
            )}
            {d.cut && (
              <div className="grid2">
                <Field label={t('orders.form.sheetW')}>
                  {(id) => (
                    <div className="inp">
                      <input id={id} className="wu" inputMode="decimal" value={d.width} onChange={(e) => set({ width: e.target.value })} />
                      <span className="u">{t('catalog.cm')}</span>
                    </div>
                  )}
                </Field>
                <Field label={t('orders.form.sheetL')}>
                  {(id) => (
                    <div className="inp">
                      <input id={id} className="wu" inputMode="decimal" value={d.length} onChange={(e) => set({ length: e.target.value })} />
                      <span className="u">{t('catalog.cm')}</span>
                    </div>
                  )}
                </Field>
                <p className="muted small">{t('orders.form.cutRollHint')}</p>
              </div>
            )}
            {d.mode === 'count' ? (
              <Field label={d.kind === 'packs' ? t('orders.form.packsCount') : t('orders.form.rollsCount')} hint={t('orders.form.countHint')}>
                {(id, desc) => (
                  <div className="inp short">
                    <input id={id} className="wu" inputMode="numeric" aria-describedby={desc} value={d.count} onChange={(e) => set({ count: e.target.value })} />
                    <span className="u">{t('orders.pcs')}</span>
                  </div>
                )}
              </Field>
            ) : units.length ? (
              <>
                <p className="muted small">{t('orders.form.pickLead')}</p>
                <PickStrip
                  units={units}
                  picked={d.unitIds}
                  own={own}
                  onToggle={(id) => set({ unitIds: d.unitIds.includes(id) ? d.unitIds.filter((x) => x !== id) : [...d.unitIds, id] })}
                />
                <div className="rcap">
                  {t('orders.form.pickedN', { count: d.unitIds.length })}
                  {d.unitIds.length > 0 && (
                    <>
                      {': '}
                      <b>
                        {units
                          .filter((u) => d.unitIds.includes(u.id))
                          .map((u) => fmtKg(u.weightKg))
                          .join(' + ')}{' '}
                        = {fmtKg(c.weightKg ?? 0)} {t('stock.kg')}
                      </b>
                    </>
                  )}
                </div>
              </>
            ) : (
              <p className="muted small">{t('orders.form.noUnits')}</p>
            )}
          </div>
        )
      )}

      {c.price && (
        <Field
          label={t('orders.form.discount')}
          hint={
            manager
              ? t('orders.form.discountHint', { max: fmtSum(c.price.maxDiscount ?? 0), floor: fmtSum(c.price.managerFloor ?? c.price.basePrice), unit })
              : t('orders.form.discountHintGm', { max: fmtSum(c.price.maxDiscount ?? 0), unit })
          }
        >
          {(id, desc) => (
            <div className="inp short lu">
              <input id={id} className="wu" inputMode="numeric" placeholder="0" aria-describedby={desc} value={d.discount} onChange={(e) => set({ discount: e.target.value })} />
              <span className="u">{unit}</span>
            </div>
          )}
        </Field>
      )}

      {c.problem && (
        <p className="err" role="alert">
          <Icon name="alert" />
          {c.problem}
        </p>
      )}
      {c.shortage && c.shortage.maxSheets > 0 && (
        <div className="shortage-fix">
          <button type="button" className="btn sm" onClick={() => set({ sheets: String(c.shortage!.maxSheets) })}>
            {t('orders.form.reduceTo', { n: fmtSum(c.shortage.maxSheets) })}
          </button>
          <span className="muted small">{t('orders.form.reduceHint')}</span>
        </div>
      )}
      {c.price && (
        <div className="calc">
          {d.kind === 'sheets' && (
            <div>
              <span>{t('orders.form.theoretical')}</span>
              <b>{c.weightKg ? `${fmtWeight(c.weightKg)} ${t('stock.kg')}` : '—'}</b>
            </div>
          )}
          {d.kind === 'sheets' && (
            <div>
              <span>{t('orders.form.payable')}</span>
              <b>{c.payableKg ? `${fmtSum(Number(c.payableKg))} ${t('stock.kg')}` : '—'}</b>
            </div>
          )}
          {d.kind === 'rolls' && (
            <div>
              <span>{d.mode === 'count' ? t('orders.form.weightApprox') : t('orders.form.weightPicked')}</span>
              <b>{c.weightKg ? `${c.approx ? '≈ ' : ''}${fmtKg(c.weightKg)} ${t('stock.kg')}` : '—'}</b>
            </div>
          )}
          <div>
            <span>{withCutLabel(d) ? t('orders.form.priceCut') : d.category === 'roll_paper' ? t('orders.form.pricePlain') : t('orders.form.price')}</span>
            <b>
              {c.unitPrice !== null ? fmtSum(c.unitPrice) : '—'} <span className="unit">{unit}</span>
            </b>
          </div>
          <div>
            <span>{t('orders.form.lineSum')}</span>
            <b>{c.sum !== null ? <Money value={c.sum} approx={c.approx && d.kind === 'rolls'} /> : '—'}</b>
          </div>
          <div>
            <span>{d.kind === 'sheets' ? t('orders.form.availableSheets') : t('orders.form.availableUnits')}</span>
            <b>{c.available === null ? '—' : d.kind === 'sheets' ? `${fmtKg(c.available)} ${t('stock.kg')}` : `${c.available} ${t('orders.pcs')}`}</b>
          </div>
        </div>
      )}
      {c.needsApproval && manager && (
        <p className="note warn-note">
          <Icon name="clock" />
          <span>{t('orders.form.needsApproval')}</span>
        </p>
      )}
    </fieldset>
  );
}

/** Позиции заказа из существующего (изменение) или для повтора (№85: повтор без цен и рулонов). */
function draftsFrom(order: OrderView, products: CatalogProduct[], keep: boolean): Draft[] {
  return order.lines
    .filter((l) => l.state !== 'cancelled')
    .map((l) => {
      const p = products.find((x) => x.id === l.productId);
      const category: Category = p?.category ?? (l.kind === 'packs' ? 'china_sheets' : 'roll_paper');
      return {
        ...blank(category),
        id: keep ? l.id : null,
        kind: l.kind,
        productId: l.productId,
        formatId: l.formatId,
        mode: keep && l.pick === 'manual' ? 'pick' : 'count',
        count: String(l.unitCount ?? l.units.length ?? 1),
        unitIds: keep && l.pick === 'manual' ? l.units.map((u) => u.id) : [],
        width: l.sheetWidthCm ?? '',
        length: l.sheetLengthCm ?? '',
        sheets: l.sheets ? String(l.sheets) : '',
        discount: keep && l.discount ? String(l.discount) : '',
        batchIds: keep ? l.batches.map((b) => b.id) : [],
        cut: l.kind === 'rolls' && Boolean(l.sheetWidthCm),
      };
    });
}

function ClientPicker({ value, onPick }: { value: { id: string; name: string } | null; onPick: (c: { id: string; name: string } | null) => void }) {
  const { t } = useTranslation();
  const [q, setQ] = useState('');
  const list = useQuery({
    queryKey: ['clients', { q, pick: true }],
    queryFn: ({ signal }) => api.clients({ q: q.trim() || undefined, view: 'all' }, signal),
    enabled: !value,
    placeholderData: keepPreviousData,
  });
  if (value) {
    return (
      <div className="client-pick">
        <span className="muted small">{t('orders.client')}</span>
        <b>{value.name}</b>
        <button type="button" className="btn quiet sm" onClick={() => onPick(null)}>
          {t('orders.form.changeClient')}
        </button>
      </div>
    );
  }
  const rows = (list.data?.rows ?? []).filter((r) => r.status === 'active').slice(0, 8);
  return (
    <div className="stack-sm">
      <label className="search">
        <Icon name="search" />
        <input type="search" autoFocus placeholder={t('orders.form.findClient')} aria-label={t('orders.form.findClient')} value={q} onChange={(e) => setQ(e.target.value)} />
      </label>
      <ul className="items client-list">
        {rows.map((r) => (
          <li key={r.id} className="item">
            <div className="item-main">
              <b>{r.name}</b>
            </div>
            <button type="button" className="btn sm" onClick={() => onPick({ id: r.id, name: r.name })}>
              {t('orders.form.choose')}
            </button>
          </li>
        ))}
        {list.isSuccess && rows.length === 0 && <li className="item muted">{t('clients.emptySearch')}</li>}
      </ul>
    </div>
  );
}

/**
 * Новый заказ или изменение (раздел 7 ТЗ: 2–3 шага). При сохранении бумага резервируется
 * автоматически (О-1); срок резерва — 1, 3 или 7 дней, по умолчанию 3 (З6-1).
 */
function FormBody({
  me,
  products,
  order,
  repeat,
  client,
  onDone,
  onCancel,
}: {
  me: Me;
  products: CatalogProduct[];
  order: OrderView | null;
  repeat: OrderView | null;
  client: { id: string; name: string } | null;
  onDone: (id: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const src = order ?? repeat;
  const [picked, setCl] = useState(client ?? (src ? { id: src.clientId, name: src.clientName } : null));
  // Из карточки клиента приходит только id: название берётся из карточки (в адресе — без данных клиента).
  const clientQ = useQuery({ queryKey: ['client', picked?.id], queryFn: ({ signal }) => api.client(picked!.id, signal), enabled: Boolean(picked && !picked.name) });
  const cl = picked ? { id: picked.id, name: picked.name || clientQ.data?.name || '…' } : null;
  const [lines, setLines] = useState<Draft[]>(() => (src ? draftsFrom(src, products, Boolean(order)) : [blank()]));
  const [urgent, setUrgent] = useState(order?.urgent ?? false);
  const [note, setNote] = useState(order?.note ?? '');
  const [days, setDays] = useState(order?.reserveDays ?? DEFAULT_RESERVE_DAYS);
  // Новый заказ: срок резерва по умолчанию из настроек (У9-17), пока менеджер не выбрал свой.
  const pub = useQuery({ queryKey: ['settings', 'public'], queryFn: ({ signal }) => api.publicSettings(signal), enabled: !order, staleTime: 60_000 });
  const daysTouched = useRef(false);
  useEffect(() => {
    if (!order && pub.data && !daysTouched.current) setDays(pub.data.reserveDaysDefault);
  }, [order, pub.data]);
  const [key] = useState(newKey); // одно оформление — один ключ: повторное нажатие не создаёт второй заказ (T-32)
  const own = new Set(order ? order.lines.flatMap((l) => l.units.map((u) => u.id)) : []);
  const cats = [...new Set(lines.map((l) => l.category))];
  const stock = useQuery({
    queryKey: ['stock', 'order-form', cats.sort().join(',')],
    queryFn: async ({ signal }) => (await Promise.all(cats.map((c) => api.stock(c, signal)))).flat(),
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  });
  const rows = stock.data ?? [];
  // Одинаковые листы двумя позициями дали бы два округления веса (ВР-3): вторая позиция помечается сразу, до сохранения.
  const sheetKey = (d: Draft) => {
    const w = size(d.width);
    const l = size(d.length);
    return d.kind === 'sheets' && d.productId && d.formatId && w && l ? [d.productId, d.formatId, ...[Number(w), Number(l)].sort((a, b) => a - b)].join('|') : null;
  };
  const calcs = lines.map((d, i) => {
    const c = calc(d, products, rows, own, t);
    const k = sheetKey(d);
    const first = k ? lines.findIndex((x) => sheetKey(x) === k) : i;
    return first < i ? { ...c, sum: null, payableKg: null, problem: t('orders.form.duplicateLine', { n: first + 1 }) } : c;
  });
  // Нехватка бумаги — сразу, до «Сохранить» (тот же расчёт, что у сервера): свободно = свободные рулоны + в резке −
  // резервы ВСЕХ заказов. При изменении заказа его собственные резервы возвращаются (сервер снимает их перед новым
  // резервом). Целые рулоны этого формата в форме берут бумагу первыми, листы — по порядку позиций.
  // Окончательная проверка остаётся на сервере при сохранении (двойная продажа невозможна).
  const pool = new Map<string, number>();
  const tenths = (kg: string | null | undefined) => (kg ? kgToTenths(Number(kg).toFixed(1)) : 0);
  const freeFor = (productId: string, formatId: string) => {
    const k = `${productId}|${formatId}`;
    if (!pool.has(k)) {
      const row = rows.find((r) => r.productId === productId && r.formatId === formatId);
      let free = tenths(row?.availableForSheetsKg);
      for (const l of order?.lines ?? []) {
        if (l.state !== 'open' || l.productId !== productId || l.formatId !== formatId) continue;
        if (l.kind === 'sheets') free += tenths(l.reservedKg);
        else if (l.kind === 'rolls') free += l.units.filter((u) => u.state === 'reserved').reduce((s, u) => s + tenths(u.weightKg), 0);
      }
      lines.forEach((x, i) => {
        if (x.kind === 'rolls' && x.productId === productId && x.formatId === formatId) free -= tenths(calcs[i]!.weightKg);
      });
      pool.set(k, free);
    }
    return k;
  };
  const batchSheetsOf = (d: Draft) => {
    if (!d.batchIds.length) return 0;
    const offer = qc.getQueryData<Array<{ id: string; sheets: number }>>(['batchOffer', d.productId, size(d.width), size(d.length)]) ?? [];
    const own = order?.lines.find((l) => l.id === d.id)?.batches ?? [];
    return [...offer, ...own].filter((b, j, all) => d.batchIds.includes(b.id) && all.findIndex((x) => x.id === b.id) === j).reduce((s, b) => s + b.sheets, 0);
  };
  lines.forEach((d, i) => {
    const c = calcs[i]!;
    const w = size(d.width);
    const l = size(d.length);
    const n = int(d.sheets);
    const gsm = c.product?.densityGsm;
    if (d.kind !== 'sheets' || c.problem || !w || !l || !n || !gsm) return;
    const k = freeFor(d.productId, d.formatId);
    const free = pool.get(k)!;
    const fromStock = Math.min(batchSheetsOf(d), n);
    const need = n > fromStock ? reserveTenths(sheetsWeightKg(w, l, gsm, n - fromStock)) : 0;
    c.available = tenthsToKg(Math.max(free, 0));
    if (need > free) {
      const maxSheets = maxSheetsForTenths(w, l, gsm, free) + fromStock;
      c.shortage = { freeKg: tenthsToKg(Math.max(free, 0)), needKg: tenthsToKg(need), maxSheets };
      c.problem = maxSheets > 0
        ? t('orders.form.shortage', { need: fmtKg(tenthsToKg(need)), free: fmtKg(tenthsToKg(Math.max(free, 0))), max: fmtSum(maxSheets) })
        : t('orders.form.shortageNone', { need: fmtKg(tenthsToKg(need)) });
    } else pool.set(k, free - need);
  });
  const manager = !hasPermission(me, 'approvals.decide');
  const set = (k: string, patch: Partial<Draft>) => setLines((ls) => ls.map((l) => (l.key === k ? { ...l, ...patch } : l)));

  const body = () => ({
    urgent,
    note: note.trim() || null,
    reserveDays: days,
    lines: lines.map(
      (d): LineBody => ({
        id: d.id,
        kind: d.kind,
        productId: d.productId,
        formatId: d.formatId,
        ...(d.kind === 'sheets'
          ? { sheetWidthCm: size(d.width), sheetLengthCm: size(d.length), sheets: int(d.sheets), ...(d.batchIds.length ? { batchIds: d.batchIds } : {}) }
          : d.mode === 'pick'
            ? { unitIds: d.unitIds }
            : { count: int(d.count) }),
        ...(d.kind === 'rolls' && d.cut ? { sheetWidthCm: size(d.width), sheetLengthCm: size(d.length) } : {}),
        discount: d.discount.trim() ? (int(d.discount) ?? 0) : 0,
      }),
    ),
  });
  const save = useMutation({
    mutationFn: async () => {
      if (order) {
        await api.updateOrder(order.id, { ...body(), version: order.version });
        return order.id;
      }
      return (await api.createOrder({ ...body(), clientId: cl!.id, idempotencyKey: key })).id;
    },
    onSuccess: async (id) => {
      await qc.invalidateQueries({ queryKey: ['orders'] });
      await qc.invalidateQueries({ queryKey: ['order', id] });
      await qc.invalidateQueries({ queryKey: ['stock'] });
      await qc.invalidateQueries({ queryKey: ['ordersAttention'] });
      onDone(id);
    },
    onError: () => void qc.invalidateQueries({ queryKey: ['stock'] }),
  });
  const ready =
    cl &&
    lines.length > 0 &&
    calcs.every((c, i) => !c.problem && c.sum !== null && (lines[i]!.kind === 'sheets' || lines[i]!.mode === 'count' || lines[i]!.unitIds.length > 0));
  const total = calcs.reduce((s, c) => s + (c.sum ?? 0), 0);
  const approxTotal = lines.some((d) => d.kind === 'rolls' && d.mode === 'count');
  const totalKg = calcs.reduce((s, c, i) => s + (lines[i]!.kind === 'packs' || !c.weightKg ? 0 : Number(c.weightKg)), 0);

  return (
    <section className="panel order-form" aria-labelledby="of-title">
      <div className="ph">
        <h2 id="of-title">{order ? t('orders.form.editTitle', { number: order.number }) : t('orders.form.newTitle')}</h2>
      </div>
      <form
        className="pb form"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (ready) save.mutate();
        }}
      >
        {order ? (
          <div className="client-pick">
            <span className="muted small">{t('orders.client')}</span>
            <b>{order.clientName}</b>
          </div>
        ) : (
          <ClientPicker value={cl} onPick={setCl} />
        )}
        {lines.map((d, i) => (
          <LineEditor
            key={d.key}
            d={d}
            n={i + 1}
            c={calcs[i]!}
            products={products}
            own={own}
            manager={manager}
            set={(p) => set(d.key, p)}
            remove={lines.length > 1 ? () => setLines((ls) => ls.filter((l) => l.key !== d.key)) : undefined}
          />
        ))}
        <div className="row-btns">
          <button type="button" className="btn" onClick={() => setLines((ls) => [...ls, blank()])}>
            <Icon name="plus" />
            {t('orders.form.addLine')}
          </button>
        </div>
        <div className="grid2">
          <div className="fld">
            <span className="lbl-like">{t('orders.form.reserveDays')}</span>
            <div className="seg-ctl" role="group" aria-label={t('orders.form.reserveDays')}>
              {ORDER_RESERVE_DAYS.map((n) => (
                <button key={n} type="button" aria-pressed={days === n} onClick={() => { daysTouched.current = true; setDays(n); }}>
                  {t('orders.days', { count: n })}
                </button>
              ))}
            </div>
            <span className="hint">{t('orders.form.reserveHint')}</span>
          </div>
          <label className="check urgent-check">
            <input type="checkbox" checked={urgent} onChange={(e) => setUrgent(e.target.checked)} />
            <span>{t('orders.form.urgent')}</span>
          </label>
        </div>
        <Field label={t('orders.form.note')}>
          {(id) => (
            <div className="inp">
              <input id={id} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
          )}
        </Field>
        <p className="note info">
          <Icon name="info" />
          <span>{t('orders.form.autoReserve')}</span>
        </p>
        <ErrorNote error={save.error} />
        <div className="tot">
          <div>
            <div className="small muted">{t('orders.total')}</div>
            <div className="big">
              {approxTotal && total > 0 ? '≈ ' : ''}
              {fmtSum(total)}
              <span className="unit">{t('orders.sum')}</span>
            </div>
          </div>
          <div>
            <div className="small muted">{t('orders.weight')}</div>
            <b>
              {fmtWeight(totalKg.toFixed(3))} {t('stock.kg')}
            </b>
          </div>
          <span className="sp" />
          <button type="button" className="btn quiet" onClick={onCancel}>
            {t('common.cancel')}
          </button>
          <button type="submit" className="btn primary" disabled={!ready || save.isPending}>
            {order ? t('orders.form.saveEdit') : t('orders.form.save')}
          </button>
        </div>
      </form>
    </section>
  );
}

export function OrderForm(props: {
  me: Me;
  order: OrderView | null;
  repeat: OrderView | null;
  client: { id: string; name: string } | null;
  onDone: (id: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const catalogs = useQuery({
    queryKey: ['catalog-all'],
    queryFn: async ({ signal }) => (await Promise.all(CATEGORIES.map((c) => api.catalog(c, false, signal)))).flat(),
  });
  if (catalogs.isError) {
    return (
      <section className="panel">
        <div className="pb">
          <ErrorNote error={catalogs.error} />
        </div>
      </section>
    );
  }
  if (!catalogs.data) {
    return (
      <section className="panel">
        <p className="pb muted">{t('common.loading')}</p>
      </section>
    );
  }
  return <FormBody {...props} products={catalogs.data} />;
}
