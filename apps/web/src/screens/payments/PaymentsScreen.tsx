import { hasPermission, type Me } from '@mars/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { Icon } from '../../icons';
import { ErrorNote } from '../../ui';
import { Money, fmtSum } from '../orders/parts';
import { ClientMoney, RefundRow } from './ClientMoney';

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

/**
 * Экран 6 «Оплаты» (ТЗ 1.1, раздел 6): кассир и бухгалтер. Слева — оплаты за сегодня и поиск клиента,
 * справа — деньги выбранного клиента и приём оплаты.
 */
export function PaymentsScreen({ me }: { me: Me }) {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const q = useDebounced(search.trim(), 250);
  // #/payments?client=<id> — сразу открыт клиент (ссылки из других разделов).
  const [clientId, setClientId] = useState<string | null>(() => new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('client'));
  const day = useQuery({ queryKey: ['finance', 'day'], queryFn: ({ signal }) => api.dayPayments(signal), refetchInterval: 30_000 });
  const found = useQuery({
    queryKey: ['finance', 'search', q],
    queryFn: ({ signal }) => api.financeClients(q, signal),
    enabled: q.length >= 2,
    placeholderData: keepPreviousData,
  });
  const att = useQuery({ queryKey: ['finance', 'attention'], queryFn: ({ signal }) => api.financeAttention(signal), enabled: hasPermission(me, 'refunds.payout') });
  const toPay = att.data?.refundsToPay ?? [];
  return (
    <div className={`cols side clients pay${clientId ? ' has-card' : ''}`}>
      <section className="panel list-panel" aria-label={t('nav.payments')}>
        {day.data && (
          <div className="pb day-sum">
            <span className="lbl">{t('fin.today')}</span>
            <b>
              <Money value={day.data.total} />
            </b>
            <span className="cl">
              {(['cash', 'bank', 'card'] as const)
                .filter((m) => day.data.byMethod[m] > 0)
                .map((m) => `${t(`fin.methods.${m}`)} ${fmtSum(day.data.byMethod[m])}`)
                .join(' · ') || t('fin.noneToday')}
            </span>
          </div>
        )}
        <ErrorNote error={day.error} />
        <div className="toolbar">
          <label className="search">
            <Icon name="search" />
            <input type="search" placeholder={t('fin.search')} aria-label={t('fin.search')} value={search} onChange={(e) => setSearch(e.target.value)} autoComplete="off" />
          </label>
        </div>
        {q.length >= 2 && found.isSuccess && found.data.length === 0 && <p className="pb muted">{t('orders.emptySearch')}</p>}
        {found.data && q.length >= 2 && (
          <ul className="items pad">
            {found.data.map((c) => (
              <li key={c.id} className={`item click${c.id === clientId ? ' sel' : ''}`}>
                <button type="button" className="item-main rowlink-block" aria-current={c.id === clientId ? 'true' : undefined} onClick={() => setClientId(c.id)}>
                  <b>{c.name}</b>
                  <span className="cl">
                    {c.phone}
                    {c.debt > 0 && ` · ${t('fin.debtShort', { sum: fmtSum(c.debt) })}`}
                    {c.unpaid > 0 && ` · ${t('fin.leftShort', { sum: fmtSum(c.unpaid) })}`}
                    {c.advance > 0 && ` · ${t('fin.advanceShort', { sum: fmtSum(c.advance) })}`}
                  </span>
                </button>
                {c.overdue && (
                  <span className="badge bad">
                    <i aria-hidden="true" />
                    {t('fin.overdueBadge')}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        {toPay.length > 0 && (
          <>
            <h3 className="list-h">{t('fin.toPay')}</h3>
            <ul className="items pad">
              {toPay.map((r) => (
                <RefundRow key={r.id} r={r} me={me} clientId={r.clientId} />
              ))}
            </ul>
          </>
        )}
        {day.data && day.data.items.length > 0 && (
          <>
            <h3 className="list-h">{t('fin.todayList')}</h3>
            <ul className="items pad">
              {day.data.items.map((p) => (
                <li key={p.id} className="item">
                  <button type="button" className="item-main rowlink-block" onClick={() => setClientId(p.clientId)}>
                    <b className={p.status === 'cancelled' ? 'struck' : undefined}>
                      {p.number} · {p.clientName}
                    </b>
                    <span className="cl">
                      {t(`fin.methods.${p.method}`)} · {p.receivedBy}
                    </span>
                  </button>
                  <span className="mv-num">
                    <Money value={p.amount} />
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
      <div className="side-col">
        {clientId ? (
          <section className="panel">
            <div className="pb">
              <button type="button" className="btn quiet sm back-link" onClick={() => setClientId(null)}>
                <Icon name="back" />
                {t('orders.back')}
              </button>
              <ClientMoney key={clientId} me={me} clientId={clientId} />
            </div>
          </section>
        ) : (
          <section className="panel empty-side">
            <p className="pb muted">{t('fin.pickHint')}</p>
          </section>
        )}
      </div>
    </div>
  );
}
