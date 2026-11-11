import {
  CATEGORIES,
  hasCutPrice,
  hasDensity,
  hasPermission,
  managerFloor,
  priceOnFormat,
  priceTermsProblem,
  type CatalogFormat,
  type CatalogProduct,
  type Category,
  type Me,
  type PriceInfo,
} from '@mars/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { PriceListButtons } from '../management/PriceList';
import { ErrorNote, Field } from '../../ui';
import { MassChange } from './MassChange';
import { StockTab, Legend } from '../stock/StockTab';
import { UnitCard } from '../stock/UnitCard';

export type CatalogPanel = { kind: 'none' } | { kind: 'view'; id: string } | { kind: 'create' } | { kind: 'mass' } | { kind: 'unit'; id: string };

/** 15000 → «15 000». */
export function fmtSum(n: number): string {
  return new Intl.NumberFormat('ru-RU').format(n);
}
/** «15 000» или «15000» → 15000; пусто → null; иначе NaN. */
export function parseSum(s: string): number | null {
  const v = s.replace(/[\s ]/g, '');
  if (!v) return null;
  return /^-?\d+$/.test(v) ? Number(v) : Number.NaN;
}

export function productLabel(p: CatalogProduct, gsm: string): string {
  return [p.manufacturer.name, p.type.name, p.densityGsm ? `${p.densityGsm} ${gsm}` : null].filter(Boolean).join(' ');
}

function formatLabel(f: CatalogFormat, t: (k: string, o?: Record<string, unknown>) => string): string {
  return f.lengthCm
    ? `${f.widthCm}×${f.lengthCm} ${t('catalog.cm')}, ${t('catalog.sheetsInPack', { count: f.sheetsPerPack })}`
    : `${f.widthCm} ${t('catalog.cm')}`;
}

function PriceCell({ price, unit, bare }: { price: PriceInfo | null; unit: string; bare?: boolean }) {
  const { t } = useTranslation();
  if (!price) return <span className="cl">{t('catalog.noPrice')}</span>;
  return (
    <span className="money">
      {fmtSum(price.basePrice)}
      <span className={bare ? "unit only-m" : "unit"}> {t("catalog.sum")} {unit}</span>
      {price.cut && (
        <span className="cl sub">
          {t('catalog.card.cutShort')}: {fmtSum(price.cut.basePrice)}
        </span>
      )}
    </span>
  );
}

// ---------- Форма цены ----------

/**
 * Новая цена позиции. Цены — целые сумы (Ц4-2). Под формой сразу видно, от какой цены
 * менеджер сможет продавать сам (Ц4-1). Чужое изменение не затирается (expectedEntryId).
 */
function PriceForm({
  productId,
  formatId,
  current,
  onDone,
  withCut = false,
}: {
  productId: string;
  formatId: string | null;
  current: PriceInfo | null;
  onDone: () => void;
  /** Рулонная бумага: вторая цена — с резкой (ВР-4). */
  withCut?: boolean;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [base, setBase] = useState(current ? String(current.basePrice) : '');
  const [disc, setDisc] = useState(current?.maxDiscount != null ? String(current.maxDiscount) : '0');
  const [min, setMin] = useState(current?.minPrice != null ? String(current.minPrice) : '');
  const [minQty, setMinQty] = useState(current?.minQtyForDiscount ?? '');
  const [reason, setReason] = useState('');
  const [cBase, setCBase] = useState(current?.cut ? String(current.cut.basePrice) : '');
  const [cDisc, setCDisc] = useState(current?.cut?.maxDiscount != null ? String(current.cut.maxDiscount) : '0');
  const [cMin, setCMin] = useState(current?.cut?.minPrice != null ? String(current.cut.minPrice) : '');
  const cut = withCut && cBase.trim() ? { basePrice: parseSum(cBase) ?? Number.NaN, maxDiscount: parseSum(cDisc) ?? 0, minPrice: parseSum(cMin) } : null;
  const terms = {
    basePrice: parseSum(base) ?? Number.NaN,
    maxDiscount: parseSum(disc) ?? 0,
    minPrice: parseSum(min),
    minQtyForDiscount: minQty.trim().replace(',', '.') || null,
  };
  const problem = base ? (Number.isNaN(terms.basePrice) || Number.isNaN(terms.maxDiscount) || Number.isNaN(terms.minPrice ?? 0) ? 'not_whole' : priceTermsProblem(terms)) : null;
  const cutProblem = cut
    ? Number.isNaN(cut.basePrice) || Number.isNaN(cut.maxDiscount) || Number.isNaN(cut.minPrice ?? 0)
      ? 'not_whole'
      : priceTermsProblem({ ...cut, minQtyForDiscount: null })
    : null;
  const save = useMutation({
    mutationFn: () => api.setPrice(productId, { ...terms, formatId, expectedEntryId: current?.entryId ?? null, reason: reason || null, ...(withCut ? { cut } : {}) }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['catalog'] });
      await qc.invalidateQueries({ queryKey: ['priceHistory', productId] });
      onDone();
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'CONFLICT') void qc.invalidateQueries({ queryKey: ['catalog'] });
    },
  });
  const sumInput = (id: string, v: string, set: (s: string) => void, d?: string) => (
    <div className="inp">
      <input id={id} aria-describedby={d} inputMode="numeric" autoComplete="off" value={v} onChange={(e) => set(e.target.value)} />
      <span className="u">{t('catalog.sum')}</span>
    </div>
  );
  const err = save.error instanceof ApiError && save.error.code === 'CONFLICT' ? null : save.error;
  return (
    <form
      className="form sec-form"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        save.mutate();
      }}
      noValidate
    >
      {withCut && <h4 className="price-kind">{t('catalog.card.plainTitle')}</h4>}
      <div className="form-1col">
        <Field label={t('catalog.card.basePrice')}>{(id) => sumInput(id, base, setBase)}</Field>
        <Field label={t('catalog.card.maxDiscount')} hint={t('catalog.card.maxDiscountHint')}>
          {(id, d) => sumInput(id, disc, setDisc, d)}
        </Field>
        <Field label={t('catalog.card.minPrice')} hint={t('catalog.card.minPriceHint')}>
          {(id, d) => sumInput(id, min, setMin, d)}
        </Field>
        <Field label={t('catalog.card.minQty')} hint={t('catalog.card.minQtyHint')}>
          {(id, d) => (
            <div className="inp">
              <input id={id} aria-describedby={d} inputMode="decimal" autoComplete="off" value={minQty} onChange={(e) => setMinQty(e.target.value)} />
            </div>
          )}
        </Field>
      </div>
      {!problem && base && withCut && <p className="muted small">{t('catalog.card.floorLine', { price: fmtSum(managerFloor(terms)) })}</p>}
      {withCut && (
        <>
          <h4 className="price-kind">{t('catalog.card.cutTitle')}</h4>
          <div className="form-1col">
            <Field label={t('catalog.card.cutPrice')} hint={t('catalog.card.cutHint')}>
              {(id, d) => sumInput(id, cBase, setCBase, d)}
            </Field>
            <Field label={t('catalog.card.maxDiscount')}>{(id) => sumInput(id, cDisc, setCDisc)}</Field>
            <Field label={t('catalog.card.minPrice')}>{(id) => sumInput(id, cMin, setCMin)}</Field>
          </div>
          {cutProblem ? (
            <p className="err" role="alert">
              <Icon name="alert" />
              {t('catalog.card.cutTitle')}: {t(`catalog.problems.${cutProblem}`)}
            </p>
          ) : (
            cut && <p className="muted small">{t('catalog.card.floorLine', { price: fmtSum(managerFloor(cut)) })}</p>
          )}
        </>
      )}
      <Field label={<>{t('catalog.card.reason')} <span className="opt">— {t('clients.form.optional')}</span></>}>
        {(id) => (
          <div className="inp">
            <input id={id} maxLength={300} autoComplete="off" value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
        )}
      </Field>
      {problem ? (
        <p className="err" role="alert">
          <Icon name="alert" />
          {t(`catalog.problems.${problem}`)}
        </p>
      ) : (
        base && !withCut && <p className="muted small">{t('catalog.card.floorLine', { price: fmtSum(managerFloor(terms)) })}</p>
      )}
      {save.error instanceof ApiError && save.error.code === 'CONFLICT' && <p className="err">{t('catalog.card.conflict')}</p>}
      <ErrorNote error={err} />
      <div className="row-btns">
        <button type="submit" className="btn primary" disabled={!base || !!problem || !!cutProblem || save.isPending}>
          {t('common.save')}
        </button>
        <button type="button" className="btn" onClick={onDone}>
          {t('common.cancel')}
        </button>
      </div>
    </form>
  );
}

/** Условия цены: основная цена, скидка, граница для менеджера. */
function PriceBlock({ price, unit, seller, withCut = false }: { price: PriceInfo | null; unit: string; seller: boolean; withCut?: boolean }) {
  const { t, i18n } = useTranslation();
  if (!price) return <p className="muted small">{t('catalog.noPrice')}</p>;
  return (
    <div className="price-block">
      {withCut && <h4 className="price-kind">{t('catalog.card.plainTitle')}</h4>}
      <p className="price-big">
        {fmtSum(price.basePrice)} <span className="unit">{t('catalog.sum')} {unit}</span>
      </p>
      {seller && price.managerFloor !== null && (
        <dl className="kv">
          <div>
            <dt>{t('catalog.cols.maxDiscount')}</dt>
            <dd>{fmtSum(price.maxDiscount ?? 0)} {t('catalog.sum')}</dd>
          </div>
          {price.minPrice !== null && (
            <div>
              <dt>{t('journal.fields.minPrice')}</dt>
              <dd>{fmtSum(price.minPrice)} {t('catalog.sum')}</dd>
            </div>
          )}
          {price.minQtyForDiscount && (
            <div>
              <dt>{t('journal.fields.minQtyForDiscount')}</dt>
              <dd>{price.minQtyForDiscount}</dd>
            </div>
          )}
          <div>
            <dt>{t('catalog.cols.floor')}</dt>
            <dd>
              <b>{fmtSum(price.managerFloor)} {t('catalog.sum')}</b>
            </dd>
          </div>
        </dl>
      )}
      {withCut && (
        <>
          <h4 className="price-kind">{t('catalog.card.cutTitle')}</h4>
          {price.cut ? (
            <>
              <p className="price-big">
                {fmtSum(price.cut.basePrice)} <span className="unit">{t('catalog.sum')} {unit}</span>
              </p>
              {seller && price.cut.managerFloor !== null && (
                <dl className="kv">
                  <div>
                    <dt>{t('catalog.cols.maxDiscount')}</dt>
                    <dd>{fmtSum(price.cut.maxDiscount ?? 0)} {t('catalog.sum')}</dd>
                  </div>
                  {price.cut.minPrice !== null && (
                    <div>
                      <dt>{t('journal.fields.minPrice')}</dt>
                      <dd>{fmtSum(price.cut.minPrice)} {t('catalog.sum')}</dd>
                    </div>
                  )}
                  <div>
                    <dt>{t('catalog.cols.floor')}</dt>
                    <dd>
                      <b>{fmtSum(price.cut.managerFloor)} {t('catalog.sum')}</b>
                    </dd>
                  </div>
                </dl>
              )}
            </>
          ) : (
            <p className="muted small">{t('catalog.card.noCut')}</p>
          )}
        </>
      )}
      <p className="cl">
        {t('catalog.card.since', { date: formatDateTime(price.since, i18n.language) })}
        {price.by ? ` · ${t('catalog.card.by', { name: price.by })}` : ''}
      </p>
    </div>
  );
}

function Sec({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="sec" aria-label={title}>
      <div className="sec-h">
        <h3>{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

// ---------- Карточка товара ----------

function FormatForm({ product, onDone }: { product: CatalogProduct; onDone: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const sheets = priceOnFormat(product.category);
  const [w, setW] = useState('');
  const [l, setL] = useState('');
  const [n, setN] = useState('');
  const add = useMutation({
    mutationFn: () =>
      api.addFormat(product.id, { widthCm: w.trim(), lengthCm: sheets ? l.trim() : null, sheetsPerPack: sheets ? Number(n) : null }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['catalog'] });
      onDone();
    },
  });
  const cmInput = (id: string, v: string, set: (s: string) => void) => (
    <div className="inp">
      <input id={id} inputMode="decimal" autoComplete="off" value={v} onChange={(e) => set(e.target.value)} />
      <span className="u">{t('catalog.cm')}</span>
    </div>
  );
  const dup = add.error instanceof ApiError && add.error.code === 'DUPLICATE';
  return (
    <form
      className="form sec-form"
      onSubmit={(e) => {
        e.preventDefault();
        add.mutate();
      }}
      noValidate
    >
      <div className={sheets ? 'grid3' : 'grid2'}>
        <Field label={sheets ? t('catalog.card.widthSheet') : t('catalog.card.width')}>{(id) => cmInput(id, w, setW)}</Field>
        {sheets && <Field label={t('catalog.card.length')}>{(id) => cmInput(id, l, setL)}</Field>}
        {sheets && (
          <Field label={t('catalog.card.sheetsPerPack')}>
            {(id) => (
              <div className="inp">
                <input id={id} inputMode="numeric" autoComplete="off" value={n} onChange={(e) => setN(e.target.value)} />
              </div>
            )}
          </Field>
        )}
      </div>
      {dup ? <p className="err">{t('catalog.card.formatExists')}</p> : <ErrorNote error={add.error} />}
      <div className="row-btns">
        <button type="submit" className="btn primary" disabled={!w || (sheets && (!l || !n)) || add.isPending}>
          {t('common.save')}
        </button>
        <button type="button" className="btn" onClick={onDone}>
          {t('common.cancel')}
        </button>
      </div>
    </form>
  );
}

function History({ product }: { product: CatalogProduct }) {
  const { t, i18n } = useTranslation();
  const q = useQuery({ queryKey: ['priceHistory', product.id], queryFn: ({ signal }) => api.priceHistory(product.id, signal) });
  const fmtOf = (id: string | null) => product.formats.find((f) => f.id === id);
  return (
    <Sec title={t('catalog.card.history')}>
      <ErrorNote error={q.error} />
      {q.isSuccess && q.data.length === 0 && <p className="muted small">{t('catalog.card.historyEmpty')}</p>}
      <ul className="items">
        {q.data?.map((h) => {
          const f = fmtOf(h.formatId);
          return (
            <li key={h.id} className="item">
              <div className="item-main">
                <b>
                  {fmtSum(h.basePrice)} {t('catalog.sum')}
                  {f ? ` · ${formatLabel(f, t)}` : ''}
                </b>
                <span className="cl">
                  {[
                    formatDateTime(h.at, i18n.language),
                    h.by,
                    h.massChange ? t('catalog.card.mass') : null,
                    `${t('catalog.cols.maxDiscount')}: ${fmtSum(h.maxDiscount)}`,
                    h.minPrice !== null ? `${t('journal.fields.minPrice')}: ${fmtSum(h.minPrice)}` : null,
                    h.cutPrice !== null
                      ? `${t('catalog.card.cutShort')}: ${fmtSum(h.cutPrice)}, ${t('catalog.cols.maxDiscount').toLowerCase()} ${fmtSum(h.cutMaxDiscount ?? 0)}${h.cutMinPrice !== null ? `, ${t('journal.fields.minPrice').toLowerCase()} ${fmtSum(h.cutMinPrice)}` : ''}`
                      : null,
                    h.reason,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </Sec>
  );
}

function ProductCard({ product, me, onBack }: { product: CatalogProduct; me: Me; onBack: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const manage = hasPermission(me, 'prices.manage');
  const seller = hasPermission(me, 'orders.all') || hasPermission(me, 'orders.own');
  const sheets = priceOnFormat(product.category);
  const unit = sheets ? t('catalog.perPack') : t('catalog.perKg');
  const [editing, setEditing] = useState<string | 'product' | null>(null);
  const [addingFormat, setAddingFormat] = useState(false);
  const [hiding, setHiding] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ['catalog'] });
  const setActive = useMutation({ mutationFn: (active: boolean) => api.setProductActive(product.id, active), onSuccess: refresh });
  const setFormat = useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) => api.setFormatActive(product.id, id, active),
    onSuccess: refresh,
  });

  return (
    <section className="panel client-card" aria-labelledby="pc-title">
      <div className="pass">
        <button type="button" className="btn quiet sm back" onClick={onBack}>
          <Icon name="back" />
          {t('catalog.card.back')}
        </button>
        <h2 id="pc-title">{productLabel(product, t('catalog.gsm'))}</h2>
        <div className="pass-line">
          <span>{t(`catalog.categories.${product.category}`)}</span>
          {!product.active && (
            <span className="badge bad">
              <i aria-hidden="true" />
              {t('catalog.inactive')}
            </span>
          )}
        </div>
        <p className="muted small">{sheets ? t('catalog.rulesSheets') : hasCutPrice(product.category) ? t('catalog.rulesRoll') : t('catalog.rules')}</p>
      </div>

      {!sheets && (
        <Sec
          title={t('catalog.card.price')}
          action={
            manage && editing !== 'product' ? (
              <button type="button" className="btn quiet sm" onClick={() => setEditing('product')}>
                <Icon name="edit" />
                {product.price ? t('catalog.card.setPrice') : t('catalog.card.firstPrice')}
              </button>
            ) : undefined
          }
        >
          {editing === 'product' ? (
            <PriceForm productId={product.id} formatId={null} current={product.price} onDone={() => setEditing(null)} withCut={hasCutPrice(product.category)} />
          ) : (
            <PriceBlock price={product.price} unit={unit} seller={seller} withCut={hasCutPrice(product.category)} />
          )}
        </Sec>
      )}

      <Sec
        title={t('catalog.card.formats')}
        action={
          manage && !addingFormat ? (
            <button type="button" className="btn quiet sm" onClick={() => setAddingFormat(true)}>
              <Icon name="plus" />
              {t('catalog.card.addFormat')}
            </button>
          ) : undefined
        }
      >
        {addingFormat && <FormatForm product={product} onDone={() => setAddingFormat(false)} />}
        {product.formats.length === 0 && !addingFormat && <p className="muted small">{t('catalog.noFormats')}</p>}
        <ul className="items">
          {product.formats.map((f) => (
            <li key={f.id} className={`item wrap${f.active ? '' : ' off'}`}>
              <div className="item-main">
                <b>{formatLabel(f, t)}</b>
                {!f.active && <span className="cl">{t('catalog.inactive')}</span>}
              </div>
              {sheets && editing !== f.id && <PriceCell price={f.price} unit={unit} />}
              {manage && (
                <div className="item-acts">
                  {sheets && editing !== f.id && f.active && (
                    <button type="button" className="btn quiet sm" aria-label={`${t('catalog.card.setPrice')}: ${formatLabel(f, t)}`} onClick={() => setEditing(f.id)}>
                      <Icon name="edit" />
                    </button>
                  )}
                  <button type="button" className="btn quiet sm" onClick={() => setFormat.mutate({ id: f.id, active: !f.active })}>
                    {f.active ? t('catalog.card.hideFormat') : t('catalog.card.showFormat')}
                  </button>
                </div>
              )}
              {sheets && editing === f.id && (
                <div className="item-full">
                  <PriceForm productId={product.id} formatId={f.id} current={f.price} onDone={() => setEditing(null)} />
                </div>
              )}
              {sheets && editing !== f.id && seller && f.price?.managerFloor != null && (
                <p className="item-full cl">
                  {t('catalog.cols.maxDiscount')}: {fmtSum(f.price.maxDiscount ?? 0)} · {t('catalog.cols.floor')}: {fmtSum(f.price.managerFloor)} {t('catalog.sum')}
                </p>
              )}
            </li>
          ))}
        </ul>
        <ErrorNote error={setFormat.error} />
      </Sec>

      {manage && <History product={product} />}

      {manage && (
        <Sec title={product.active ? t('catalog.card.hide') : t('catalog.card.show')}>
          {product.active && !hiding ? (
            <button type="button" className="btn danger sm" onClick={() => setHiding(true)}>
              {t('catalog.card.hide')}
            </button>
          ) : product.active ? (
            <div className="confirm-line">
              <p className="muted small">{t('catalog.card.hideLead')}</p>
              <div className="row-btns">
                <button type="button" className="btn danger sm" disabled={setActive.isPending} onClick={() => setActive.mutate(false)}>
                  {t('catalog.card.hide')}
                </button>
                <button type="button" className="btn sm" onClick={() => setHiding(false)}>
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          ) : (
            <button type="button" className="btn sm" disabled={setActive.isPending} onClick={() => setActive.mutate(true)}>
              {t('catalog.card.show')}
            </button>
          )}
          <ErrorNote error={setActive.error} />
        </Sec>
      )}
    </section>
  );
}

// ---------- Новый товар ----------

function ProductForm({ category, onDone, onOpen }: { category: Category; onDone: () => void; onOpen: (id: string, cat: Category) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const refs = useQuery({ queryKey: ['catalogRefs'], queryFn: ({ signal }) => api.catalogRefs(signal) });
  const [cat, setCat] = useState<Category>(category);
  const [mName, setMName] = useState('');
  const [tName, setTName] = useState('');
  const [density, setDensity] = useState('');
  const laminate = cat === 'laminate';
  const types = (laminate ? refs.data?.laminateTypes : refs.data?.paperTypes) ?? [];
  const pick = (list: Array<{ id: string; name: string }>, v: string) =>
    list.find((x) => x.name.toLocaleLowerCase('ru') === v.trim().toLocaleLowerCase('ru'));
  const create = useMutation({
    mutationFn: () => {
      const m = pick(refs.data?.manufacturers ?? [], mName);
      const ty = pick(types, tName);
      return api.createProduct({
        category: cat,
        manufacturerId: m?.id ?? null,
        manufacturerName: m ? null : mName.trim(),
        typeId: ty?.id ?? null,
        typeName: ty ? null : tName.trim(),
        densityGsm: hasDensity(cat) ? Number(density) : null,
      });
    },
    onSuccess: async (res) => {
      await qc.invalidateQueries({ queryKey: ['catalog'] });
      await qc.invalidateQueries({ queryKey: ['catalogRefs'] });
      onOpen(res.id, cat);
    },
  });
  const existing = create.error instanceof ApiError && create.error.code === 'DUPLICATE' ? create.error.body.fields?.existingId : undefined;
  const densityOk = !hasDensity(cat) || (/^\d{2,4}$/.test(density) && Number(density) >= 10 && Number(density) <= 2000);
  return (
    <section className="panel" aria-labelledby="pf-title">
      <div className="ph">
        <h2 id="pf-title">{t('catalog.form.title')}</h2>
      </div>
      <form
        className="pb form"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
        noValidate
      >
        <div className="fld">
          <span className="lbl" id="pf-cat">
            {t('catalog.form.category')}
          </span>
          <div className="seg-ctl wrap" role="group" aria-labelledby="pf-cat">
            {CATEGORIES.map((c) => (
              <button key={c} type="button" aria-pressed={cat === c} onClick={() => setCat(c)}>
                {t(`catalog.categories.${c}`)}
              </button>
            ))}
          </div>
        </div>
        <Field label={t('catalog.form.manufacturer')} hint={t('catalog.form.manufacturerHint')}>
          {(id, d) => (
            <div className="inp">
              <input id={id} aria-describedby={d} list="mf-list" autoComplete="off" value={mName} onChange={(e) => setMName(e.target.value)} />
              <datalist id="mf-list">
                {refs.data?.manufacturers.map((m) => <option key={m.id} value={m.name} />)}
              </datalist>
            </div>
          )}
        </Field>
        <Field label={laminate ? t('catalog.form.typeLaminate') : t('catalog.form.type')} hint={laminate ? t('catalog.form.typeHintLaminate') : t('catalog.form.typeHint')}>
          {(id, d) => (
            <div className="inp">
              <input id={id} aria-describedby={d} list="type-list" autoComplete="off" value={tName} onChange={(e) => setTName(e.target.value)} />
              <datalist id="type-list">
                {types.map((x) => <option key={x.id} value={x.name} />)}
              </datalist>
            </div>
          )}
        </Field>
        {hasDensity(cat) && (
          <Field label={t('catalog.form.density')}>
            {(id) => (
              <div className="inp narrow">
                <input id={id} inputMode="numeric" autoComplete="off" value={density} onChange={(e) => setDensity(e.target.value)} />
                <span className="u">{t('catalog.gsm')}</span>
              </div>
            )}
          </Field>
        )}
        {existing ? (
          <div className="dup" role="alert">
            <p>
              <Icon name="alert" />
              <span>{t('catalog.form.exists')}</span>
            </p>
            <button type="button" className="btn sm" onClick={() => onOpen(existing, cat)}>
              {t('catalog.form.open')}
            </button>
          </div>
        ) : (
          <ErrorNote error={create.error} />
        )}
        <div className="row-btns">
          <button type="submit" className="btn primary" disabled={!mName.trim() || !tName.trim() || !densityOk || create.isPending}>
            {t('catalog.form.create')}
          </button>
          <button type="button" className="btn" onClick={onDone}>
            {t('common.cancel')}
          </button>
        </div>
      </form>
    </section>
  );
}

// ---------- Экран ----------

/**
 * «Каталог и цены»: товары по производителям (№45), цены и условия скидки.
 * Смотрят все, у кого есть «Наличие»; меняют владелец и главный менеджер.
 */
export function CatalogScreen({ me, panel, setPanel }: { me: Me; panel: CatalogPanel; setPanel: (p: CatalogPanel) => void }) {
  const { t } = useTranslation();
  const manage = hasPermission(me, 'prices.manage');
  const seller = hasPermission(me, 'orders.all') || hasPermission(me, 'orders.own');
  const [category, setCategory] = useState<Category>('roll_paper');
  const [search, setSearch] = useState('');
  const [inactive, setInactive] = useState(false);
  // Экран 5 «Наличие»: остатки и прайс в одном разделе (ТЗ 1.1, раздел 6).
  const [view, setView] = useState<'stock' | 'prices'>('stock');
  const list = useQuery({
    queryKey: ['catalog', category, inactive],
    queryFn: ({ signal }) => api.catalog(category, inactive, signal),
    placeholderData: keepPreviousData,
  });
  const sheets = priceOnFormat(category);
  const unit = sheets ? t('catalog.perPack') : t('catalog.perKg');
  const gsm = t('catalog.gsm');

  const rows = useMemo(() => {
    const q = search.trim().toLocaleLowerCase('ru');
    return (list.data ?? []).filter((p) => !q || productLabel(p, gsm).toLocaleLowerCase('ru').includes(q));
  }, [list.data, search, gsm]);
  const groups = useMemo(() => {
    const m = new Map<string, CatalogProduct[]>();
    for (const p of rows) m.set(p.manufacturer.name, [...(m.get(p.manufacturer.name) ?? []), p]);
    return [...m.entries()];
  }, [rows]);
  const selectedId = panel.kind === 'view' ? panel.id : null;
  const selected = (list.data ?? []).find((p) => p.id === selectedId);
  const cols = 2 + (sheets ? 0 : 1) + (seller ? 2 : 0);

  const productRow = (p: CatalogProduct, f: CatalogFormat | null) => {
    const price = f ? f.price : p.price;
    return (
      <tr key={f?.id ?? p.id} className={`click${p.id === selectedId ? ' sel' : ''}${p.active ? '' : ' off'}`} onClick={() => setPanel({ kind: 'view', id: p.id })}>
        <td>
          <button
            type="button"
            className="rowlink"
            onClick={(e) => {
              e.stopPropagation();
              setPanel({ kind: 'view', id: p.id });
            }}
          >
            {[p.type.name, p.densityGsm ? `${p.densityGsm} ${gsm}` : null].filter(Boolean).join(' · ')}
          </button>
          {f && <span className="cl sub">{formatLabel(f, t)}</span>}
          {!p.active && <span className="cl sub">{t('catalog.inactive')}</span>}
        </td>
        {!sheets && (
          <td className="cl fmts">
            {p.formats.filter((x) => x.active).map((x) => x.widthCm).join(' · ') || t('catalog.noFormats')}
            {p.formats.some((x) => x.active) ? ` ${t('catalog.cm')}` : ''}
          </td>
        )}
        <td className="num">
          <PriceCell price={price} unit={unit} bare />
        </td>
        {seller && <td className="num cl hide-n">{price?.maxDiscount != null ? fmtSum(price.maxDiscount) : '—'}</td>}
        {seller && <td className="num hide-n">{price?.managerFloor != null ? fmtSum(price.managerFloor) : '—'}</td>}
      </tr>
    );
  };

  return (
    <div className={`cols side clients catalog${panel.kind !== 'none' ? ' has-card' : ''}`}>
      <section className="panel list-panel" aria-label={t('nav.catalog')}>
        <div className="tabs" role="tablist">
          {(['stock', 'prices'] as const).map((v) => (
            <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => setView(v)}>
              {t(`stock.views.${v}`)}
            </button>
          ))}
        </div>
        <div className="filters cat-tabs" role="group">
          {CATEGORIES.map((c) => (
            <button key={c} type="button" className="chip" aria-pressed={category === c} onClick={() => setCategory(c)}>
              {t(`catalog.categories.${c}`)}
            </button>
          ))}
        </div>
        <div className="toolbar">
          <label className="search">
            <Icon name="search" />
            <input type="search" placeholder={t('catalog.search')} aria-label={t('catalog.search')} value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
          {view === 'stock' ? (
            <Legend />
          ) : (
          <div className="row-btns no-print">
            {manage && (
              <button type="button" className="btn" onClick={() => setPanel({ kind: 'mass' })}>
                <Icon name="percent" />
                {t('catalog.massChange')}
              </button>
            )}
            <PriceListButtons />
            <button type="button" className="btn hide-m" onClick={() => window.print()}>
              {t('catalog.print')}
            </button>
          </div>
          )}
        </div>
        {view === 'stock' && <StockTab category={category} search={search} onUnit={(id) => setPanel({ kind: 'unit', id })} />}
        {view === 'prices' && manage && (
          <label className="check pad-x no-print">
            <input type="checkbox" checked={inactive} onChange={(e) => setInactive(e.target.checked)} />
            <span>{t('catalog.showInactive')}</span>
          </label>
        )}
        {view === 'prices' && <p className="pb muted small rules">{sheets ? t('catalog.rulesSheets') : hasCutPrice(category) ? t('catalog.rulesRoll') : t('catalog.rules')}</p>}
        {view === 'prices' && list.isPending && <p className="pb muted">{t('common.loading')}</p>}
        {view === 'prices' && <ErrorNote error={list.error} />}
        {view === 'prices' && list.isSuccess && rows.length === 0 && <p className="pb muted">{search ? t('catalog.emptySearch') : t('catalog.empty')}</p>}
        {view === 'prices' && rows.length > 0 && (
          <table className="rt price-table" aria-busy={list.isFetching}>
            <thead>
              <tr>
                <th>{t('catalog.cols.product')}</th>
                {!sheets && <th>{t('catalog.cols.formats')}</th>}
                <th className="num">
                  {t('catalog.cols.price')}, {t('catalog.sum')} {unit}
                </th>
                {seller && <th className="num hide-n">{t('catalog.cols.maxDiscount')}</th>}
                {seller && <th className="num hide-n">{t('catalog.cols.floor')}</th>}
              </tr>
            </thead>
            {groups.map(([name, items]) => (
              <tbody key={name}>
                <tr className="grp">
                  <th colSpan={cols} scope="rowgroup">
                    {name}
                  </th>
                </tr>
                {items.flatMap((p) => (sheets ? (p.formats.length ? p.formats.map((f) => productRow(p, f)) : [productRow(p, null)]) : [productRow(p, null)]))}
              </tbody>
            ))}
          </table>
        )}
      </section>

      <div className="side-col no-print">
        {panel.kind === 'create' && <ProductForm category={category} onDone={() => setPanel({ kind: 'none' })} onOpen={(id, cat) => { setCategory(cat); setPanel({ kind: 'view', id }); }} />}
        {panel.kind === 'unit' && <UnitCard key={panel.id} id={panel.id} onBack={() => setPanel({ kind: 'none' })} />}
        {panel.kind === 'mass' && <MassChange category={category} products={list.data ?? []} onDone={() => setPanel({ kind: 'none' })} />}
        {panel.kind === 'view' && selected && <ProductCard key={selected.id} product={selected} me={me} onBack={() => setPanel({ kind: 'none' })} />}
        {panel.kind === 'view' && !selected && list.isSuccess && (
          <section className="panel">
            <p className="pb muted">{t('errors.NOT_FOUND')}</p>
          </section>
        )}
        {panel.kind === 'none' && (
          <section className="panel empty-side">
            <p className="pb muted">{view === 'stock' ? t('stock.pickHint') : t('catalog.pickHint')}</p>
          </section>
        )}
      </div>
    </div>
  );
}
