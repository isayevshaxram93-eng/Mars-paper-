import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote } from '../../ui';
import { fmtKg } from './StockTab';

/** Карточка рулона и история его движений (№100–101). */
export function UnitCard({ id, onBack }: { id: string; onBack: () => void }) {
  const { t, i18n } = useTranslation();
  const q = useQuery({ queryKey: ['unit', id], queryFn: ({ signal }) => api.unit(id, signal) });
  const u = q.data;
  return (
    <section className="panel client-card" aria-labelledby="uc-title">
      <div className="pass">
        <button type="button" className="btn quiet sm back" onClick={onBack}>
          <Icon name="back" />
          {t('stock.back')}
        </button>
        {q.isPending && <p className="muted">{t('common.loading')}</p>}
        <ErrorNote error={q.error} />
        {u && (
          <>
            <h2 id="uc-title">{u.number}</h2>
            <div className="pass-line">
              <span>
                {u.label} · {u.format}
              </span>
              <span className={`badge ${u.state === 'free' ? 'ok' : u.state === 'reserved' || u.state === 'cutting' ? 'wait' : 'bad'}`}>
                <i aria-hidden="true" />
                {t(`stock.states.${u.state}`)}
              </span>
            </div>
            <p className="price-big">
              {fmtKg(u.currentKg)} <span className="unit">{t('stock.kg')}</span>
            </p>
          </>
        )}
      </div>
      {u && (
        <>
          <section className="sec" aria-label={t('stock.unit.data')}>
            <dl className="kv">
              {u.factoryNumber && (
                <div>
                  <dt>{t('stock.unit.factory')}</dt>
                  <dd>{u.factoryNumber}</dd>
                </div>
              )}
              <div>
                <dt>{t('stock.unit.initial')}</dt>
                <dd>{u.initialKg ? `${fmtKg(u.initialKg)} ${t('stock.kg')}` : '—'}</dd>
              </div>
              <div>
                <dt>{t('stock.unit.declared')}</dt>
                <dd>
                  {fmtKg(u.declaredKg)} {t('stock.kg')}
                </dd>
              </div>
              <div>
                <dt>{t('stock.unit.receipt')}</dt>
                <dd>{u.receiptNumber}</dd>
              </div>
              {u.cutter && (
                <div>
                  <dt>{t('stock.unit.cutter')}</dt>
                  <dd>{u.cutter}</dd>
                </div>
              )}
              {u.costPerKgUsd && (
                <div>
                  <dt>{t('stock.unit.cost')}</dt>
                  <dd>${u.costPerKgUsd}</dd>
                </div>
              )}
            </dl>
          </section>
          <section className="sec" aria-label={t('stock.unit.history')}>
            <div className="sec-h">
              <h3>{t('stock.unit.history')}</h3>
            </div>
            <ul className="items">
              {u.movements.map((m) => (
                <li key={m.id} className="item">
                  <div className="item-main">
                    <b>{t(`stock.moves.${m.type}`)}</b>
                    <span className="cl">{[formatDateTime(m.at, i18n.language), m.by, m.reason].filter(Boolean).join(' · ')}</span>
                  </div>
                  <span className="mv-num">
                    <span className={Number(m.deltaKg) < 0 ? 'neg' : ''}>
                      {Number(m.deltaKg) > 0 ? '+' : ''}
                      {fmtKg(m.deltaKg)}
                    </span>
                    <span className="cl"> → {fmtKg(m.weightAfterKg)}</span>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </section>
  );
}
