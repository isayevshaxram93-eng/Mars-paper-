import { hasPermission, type Category, type Me, type SheetBatchView, type StockRow, type UnitChip } from '@mars/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { ErrorNote } from '../../ui';

/** «2985.0» → «2 985», «780.5» → «780,5». */
export function fmtKg(kg: string | number): string {
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(Number(kg));
}

/**
 * Строка рулонов (DESIGN.md, Roll Strip): все рулоны позиции одной полосой, длина отрезка
 * пропорциональна весу; свободен / в резерве / в резке. Нажатие на рулон открывает его историю (№101).
 */
export function RollStrip({ units, onPick }: { units: UnitChip[]; onPick?: (u: UnitChip) => void }) {
  const { t } = useTranslation();
  return (
    <div className="rolls" role="list">
      {units.map((u) => (
        <button
          key={u.id}
          type="button"
          role="listitem"
          className={`seg${u.state === 'reserved' ? ' res' : u.state === 'cutting' ? ' cut' : ''}`}
          style={{ flexGrow: Math.max(Number(u.weightKg), 1) }}
          title={`${u.number} · ${fmtKg(u.weightKg)} ${t('stock.kg')} · ${t(`stock.states.${u.state}`)}`}
          aria-label={`${u.number}, ${fmtKg(u.weightKg)} ${t('stock.kg')}, ${t(`stock.states.${u.state}`)}`}
          onClick={() => onPick?.(u)}
        >
          <span>{fmtKg(u.weightKg)}</span>
        </button>
      ))}
    </div>
  );
}

export function Legend() {
  const { t } = useTranslation();
  return (
    <div className="legend" aria-hidden="true">
      <span>
        <i />
        {t('stock.states.free')}
      </span>
      <span>
        <i className="res" />
        {t('stock.states.reserved')}
      </span>
      <span>
        <i className="cut" />
        {t('stock.states.cutting')}
      </span>
    </div>
  );
}

function rowTitle(r: StockRow, t: (k: string, o?: Record<string, unknown>) => string): string {
  return [
    r.type,
    r.densityGsm ? `${r.densityGsm} ${t('catalog.gsm')}` : null,
    r.lengthCm ? `${r.widthCm}×${r.lengthCm} ${t('catalog.cm')}` : `${r.widthCm} ${t('catalog.cm')}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * «Наличие» (экран 5, №45, №47, №98): производитель → вид → плотность → формат,
 * веса рулонов через «+», количество, всего и свободно. Себестоимости здесь нет ни у кого.
 */
/** Фактический вес партии (ВР-12): необязательно, только контроль — на оплату не влияет. */
function BatchWeight({ b }: { b: SheetBatchView }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const me = qc.getQueryData<Me>(['me']);
  const can = !!me && (hasPermission(me, 'cutting.work') || hasPermission(me, 'sheets_weight.all') || hasPermission(me, 'sheets_weight.own'));
  const [open, setOpen] = useState(false);
  const [kg, setKg] = useState('');
  const save = useMutation({
    mutationFn: () => api.weighBatch(b.id, kg.trim().replace(',', '.')),
    onSuccess: async () => {
      setOpen(false);
      await qc.invalidateQueries({ queryKey: ['stock', 'sheetBatches'] });
    },
  });
  return (
    <div className="item-full">
      <span className="cl">
        {t('sheetBatches.weights', { exact: b.exactKg.replace('.', ','), payable: fmtKg(b.payableKg) })}
        {b.weightKg ? ` · ${t('sheetBatches.weighed', { kg: fmtKg(b.weightKg) })}` : ''}
      </span>
      {can && !open && (
        <button type="button" className="btn quiet sm" onClick={() => setOpen(true)}>
          {b.weightKg ? t('sheetBatches.reweigh') : t('sheetBatches.weigh')}
        </button>
      )}
      {open && (
        <form
          className="row-btns"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <div className="inp short">
            <input inputMode="decimal" aria-label={t('sheetBatches.weightLabel')} placeholder={t('sheetBatches.weightLabel')} value={kg} onChange={(e) => setKg(e.target.value)} />
            <span className="u">{t('stock.kg')}</span>
          </div>
          <button type="submit" className="btn sm" disabled={!/^\d{1,6}([.,]\d)?$/.test(kg.trim()) || save.isPending}>
            {t('common.save')}
          </button>
          <button type="button" className="btn quiet sm" onClick={() => setOpen(false)}>
            {t('common.cancel')}
          </button>
          <span className="cl">{t('sheetBatches.controlOnly')}</span>
        </form>
      )}
      <ErrorNote error={save.error} />
    </div>
  );
}

/** Готовые листы (Л-7, ВР-12): лишние листы, от которых отказался клиент; продаются целыми партиями по расчётному весу. */
function SheetBatches() {
  const { t } = useTranslation();
  const q = useQuery({ queryKey: ['stock', 'sheetBatches'], queryFn: ({ signal }) => api.sheetBatches(signal), refetchInterval: 60_000 });
  if (!q.data?.length) return null;
  return (
    <section className="pb batches" aria-labelledby="batches-h">
      <h3 className="list-h" id="batches-h">
        {t('sheetBatches.title')}
      </h3>
      <p className="muted small">{t('sheetBatches.lead')}</p>
      <ul className="items">
        {q.data.map((b) => (
          <li key={b.id} className="item wrap">
            <div className="item-main">
              <b>{b.label}</b>
              <span className="cl">{t('sheetBatches.from', { number: b.number, order: b.orderNumber })}</span>
            </div>
            <span className="mv-num">{t('sheetBatches.item', { size: b.size, n: new Intl.NumberFormat('ru-RU').format(b.sheets) })}</span>
            <BatchWeight b={b} />
          </li>
        ))}
      </ul>
    </section>
  );
}

export function StockTab({ category, search, onUnit }: { category: Category; search: string; onUnit: (id: string) => void }) {
  const { t } = useTranslation();
  const q = useQuery({
    queryKey: ['stock', category],
    queryFn: ({ signal }) => api.stock(category, signal),
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  });
  const packs = category === 'china_sheets';
  const rows = useMemo(() => {
    const s = search.trim().toLocaleLowerCase('ru');
    return (q.data ?? []).filter((r) => !s || `${r.manufacturer} ${rowTitle(r, t)}`.toLocaleLowerCase('ru').includes(s));
  }, [q.data, search, t]);
  const groups = useMemo(() => {
    const m = new Map<string, StockRow[]>();
    for (const r of rows) m.set(r.manufacturer, [...(m.get(r.manufacturer) ?? []), r]);
    return [...m.entries()];
  }, [rows]);

  if (q.isPending) return <p className="pb muted">{t('common.loading')}</p>;
  return (
    <>
      <ErrorNote error={q.error} />
      {q.isSuccess && rows.length === 0 && <p className="pb muted">{search ? t('catalog.emptySearch') : t('stock.empty')}</p>}
      {rows.length > 0 && (
        <table className="rt stock-table" aria-busy={q.isFetching}>
          <thead>
            <tr>
              <th>{t('stock.cols.item')}</th>
              <th className="strip-col">{packs ? t('stock.cols.packs') : t('stock.cols.rolls')}</th>
              <th className="num hide-n">{packs ? t('stock.cols.countPacks') : t('stock.cols.count')}</th>
              <th className="num hide-n">{t('stock.cols.total')}</th>
              <th className="num">{t('stock.cols.free')}</th>
            </tr>
          </thead>
          {groups.map(([name, items]) => {
            const total = items.reduce((s, r) => s + Number(r.totalKg), 0);
            const count = items.reduce((s, r) => s + r.units.length, 0);
            return (
              <tbody key={name}>
                <tr className="grp">
                  <th colSpan={5} scope="rowgroup">
                    {name}
                    <span className="grp-sum">
                      {t('stock.groupSum', { count, kg: fmtKg(total.toFixed(1)) })}
                    </span>
                  </th>
                </tr>
                {items.map((r) => {
                  const reserved = Number(r.reservedUnitsKg) + Number(r.reservedWeightKg);
                  return (
                    <tr key={`${r.productId}-${r.formatId}`}>
                      <td>
                        <span className="idn">{[r.type, r.densityGsm ? `${r.densityGsm} ${t('catalog.gsm')}` : null].filter(Boolean).join(' · ')}</span>
                        <span className="cl sub">{r.lengthCm ? `${r.widthCm}×${r.lengthCm} ${t('catalog.cm')}` : `${r.widthCm} ${t('catalog.cm')}`}</span>
                        {packs && r.sheetsPerPack && <span className="cl sub">{t('catalog.sheetsInPack', { count: r.sheetsPerPack })}</span>}
                        {Number(r.reservedWeightKg) > 0 && <span className="cl sub">{t('stock.forSheets', { kg: fmtKg(r.reservedWeightKg) })}</span>}
                      </td>
                      <td className="strip-col">
                        <RollStrip units={r.units} onPick={(u) => onUnit(u.id)} />
                        <div className="rcap">
                          {r.units.map((u, i) => (
                            <span key={u.id}>
                              {i > 0 && ' + '}
                              <button type="button" className="kg-link" onClick={() => onUnit(u.id)}>
                                {fmtKg(u.weightKg)}
                              </button>
                              {u.partial && <span className="cl"> ({t('stock.partial')})</span>}
                            </span>
                          ))}
                          {' = '}
                          <b>
                            {fmtKg(r.totalKg)} {t('stock.kg')}
                          </b>
                        </div>
                      </td>
                      <td className="num hide-n">{r.units.length}</td>
                      <td className="num hide-n">{fmtKg(r.totalKg)}</td>
                      <td className="num">
                        <span className="only-m cl">{t('stock.cols.free')} </span>
                        <span className="nowrap"><b>{fmtKg(r.freeKg)}</b> <span className="unit">{t('stock.kg')}</span></span>
                        {reserved > 0 && <span className="cl sub">{t('stock.reservedSub', { kg: fmtKg(reserved.toFixed(1)) })}</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            );
          })}
        </table>
      )}
      {category === 'roll_paper' && <SheetBatches />}
    </>
  );
}
