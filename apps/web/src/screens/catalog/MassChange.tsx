import { PERCENT_PATTERN, type CatalogProduct, type Category, type MassChangeRow } from '@mars/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, api, type MassChangeBody } from '../../api';
import { ErrorNote, Field } from '../../ui';
import { fmtSum, parseSum } from './CatalogScreen';

/**
 * Массовое изменение цен (№147): выбор по производителю, виду, плотности; в процентах
 * (округление до целого сума, Ц4-2) или новой ценой; обязательный просмотр «старая → новая».
 */
export function MassChange({ category, products, onDone }: { category: Category; products: CatalogProduct[]; onDone: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [manufacturerId, setManufacturerId] = useState('');
  const [typeId, setTypeId] = useState('');
  const [density, setDensity] = useState('');
  const [mode, setMode] = useState<'percent' | 'price'>('percent');
  // Какая цена меняется (ВР-4): без резки или с резкой — только у рулонной бумаги.
  const [target, setTarget] = useState<'plain' | 'cut'>('plain');
  const twoPrices = category === 'roll_paper';
  const [value, setValue] = useState('');
  const [rows, setRows] = useState<MassChangeRow[] | null>(null);
  const [done, setDone] = useState<number | null>(null);

  const opts = useMemo(() => {
    const uniq = <T,>(xs: T[], key: (x: T) => string) => [...new Map(xs.map((x) => [key(x), x])).values()];
    const active = products.filter((p) => p.active);
    return {
      manufacturers: uniq(active.map((p) => p.manufacturer), (m) => m.id).sort((a, b) => a.name.localeCompare(b.name)),
      types: uniq(active.map((p) => p.type), (x) => x.id).sort((a, b) => a.name.localeCompare(b.name)),
      densities: [...new Set(active.map((p) => p.densityGsm).filter((d): d is number => d !== null))].sort((a, b) => a - b),
    };
  }, [products]);

  const normalized = value.trim().replace(',', '.').replace('−', '-');
  const valid = mode === 'percent' ? PERCENT_PATTERN.test(normalized) && Number(normalized) >= -90 && Number(normalized) !== 0 : (parseSum(value) ?? 0) > 0;
  const body = (): MassChangeBody => ({
    category,
    ...(manufacturerId ? { manufacturerId } : {}),
    ...(typeId ? { typeId } : {}),
    ...(density ? { densityGsm: Number(density) } : {}),
    mode,
    value: mode === 'percent' ? normalized : (parseSum(value) as number),
    target: twoPrices ? target : 'plain',
  });
  const reset = () => {
    setRows(null);
    setDone(null);
  };

  const preview = useMutation({ mutationFn: () => api.massPreview(body()), onSuccess: (r) => setRows(r) });
  const apply = useMutation({
    mutationFn: () => api.massApply({ ...body(), expected: Object.fromEntries((rows ?? []).map((r) => [r.formatId ?? r.productId, r.entryId])) }),
    onSuccess: async (r) => {
      setDone(r.changed);
      setRows(null);
      await qc.invalidateQueries({ queryKey: ['catalog'] });
      await qc.invalidateQueries({ queryKey: ['priceHistory'] });
    },
  });
  const changing = (rows ?? []).filter((r) => r.problem === null && r.newPrice !== r.oldPrice);
  const stale = apply.error instanceof ApiError && apply.error.code === 'CONFLICT';

  const select = (label: string, v: string, set: (s: string) => void, all: string, items: Array<{ value: string; label: string }>) => (
    <Field label={label}>
      {(id) => (
        <div className="inp">
          <select
            id={id}
            value={v}
            onChange={(e) => {
              set(e.target.value);
              reset();
            }}
          >
            <option value="">{all}</option>
            {items.map((i) => (
              <option key={i.value} value={i.value}>
                {i.label}
              </option>
            ))}
          </select>
        </div>
      )}
    </Field>
  );

  return (
    <section className="panel" aria-labelledby="mc-title">
      <div className="ph">
        <h2 id="mc-title">{t('catalog.mass.title')}</h2>
      </div>
      <div className="pb form">
        <p className="muted">
          {t(`catalog.categories.${category}`)}. {t('catalog.mass.lead')}
        </p>
        {select(t('catalog.form.manufacturer'), manufacturerId, setManufacturerId, t('catalog.mass.allManufacturers'), opts.manufacturers.map((m) => ({ value: m.id, label: m.name })))}
        <div className="grid2">
          {select(t('catalog.form.type'), typeId, setTypeId, t('catalog.mass.allTypes'), opts.types.map((x) => ({ value: x.id, label: x.name })))}
          {category !== 'laminate' &&
            select(t('catalog.form.density'), density, setDensity, t('catalog.mass.allDensities'), opts.densities.map((d) => ({ value: String(d), label: `${d} ${t('catalog.gsm')}` })))}
        </div>
        {twoPrices && (
          <div className="fld">
            <span className="lbl" id="mc-target">
              {t('catalog.mass.target')}
            </span>
            <div className="seg-ctl" role="group" aria-labelledby="mc-target">
              {(['plain', 'cut'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={target === m}
                  onClick={() => {
                    setTarget(m);
                    reset();
                  }}
                >
                  {t(`catalog.mass.targets.${m}`)}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="fld">
          <span className="lbl" id="mc-mode">
            {t('catalog.mass.mode')}
          </span>
          <div className="seg-ctl" role="group" aria-labelledby="mc-mode">
            {(['percent', 'price'] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={mode === m}
                onClick={() => {
                  setMode(m);
                  setValue('');
                  reset();
                }}
              >
                {t(`catalog.mass.${m}`)}
              </button>
            ))}
          </div>
        </div>
        <Field label={mode === 'percent' ? t('catalog.mass.percentLabel') : t('catalog.mass.priceLabel')} hint={mode === 'percent' ? t('catalog.mass.percentHint') : undefined}>
          {(id, d) => (
            <div className="inp narrow">
              <input
                id={id}
                aria-describedby={d}
                inputMode={mode === 'percent' ? 'decimal' : 'numeric'}
                autoComplete="off"
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                  reset();
                }}
              />
              <span className="u">{mode === 'percent' ? '%' : t('catalog.sum')}</span>
            </div>
          )}
        </Field>
        <div className="row-btns">
          <button type="button" className="btn" disabled={!valid || preview.isPending} onClick={() => preview.mutate()}>
            {t('catalog.mass.preview')}
          </button>
          <button type="button" className="btn quiet" onClick={onDone}>
            {t('common.cancel')}
          </button>
        </div>
        <ErrorNote error={preview.error} />
        {done !== null && <p className="ok-note">{t('catalog.mass.done', { count: done })}</p>}
      </div>

      {rows && (
        <div className="mass-preview">
          {rows.length === 0 ? (
            <p className="pb muted">{t('catalog.mass.none')}</p>
          ) : (
            <table className="rt">
              <thead>
                <tr>
                  <th>{t('catalog.mass.cols.item')}</th>
                  <th className="num">{t('catalog.mass.cols.old')}</th>
                  <th className="num">{t('catalog.mass.cols.new')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.formatId ?? r.productId} className={r.problem ? 'off' : ''}>
                    <td>
                      {r.label}
                      {r.problem && <span className="err sub">{t('catalog.mass.skipped')}</span>}
                    </td>
                    <td className="num cl">{fmtSum(r.oldPrice)}</td>
                    <td className="num">
                      <b>{fmtSum(r.newPrice)}</b>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {changing.length > 0 && (
            <div className="pb row-btns">
              <button type="button" className="btn primary" disabled={apply.isPending} onClick={() => apply.mutate()}>
                {t('catalog.mass.apply')} ({changing.length})
              </button>
            </div>
          )}
          {stale ? <p className="pb err">{t('catalog.mass.stale')}</p> : <ErrorNote error={apply.error} />}
        </div>
      )}
    </section>
  );
}
