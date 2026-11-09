import { hasPermission, type Me } from '@mars/shared';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { Money, fmtSum } from '../orders/parts';
import { RefundRow } from './ClientMoney';

const open = (id: string) => {
  window.location.hash = `#/orders?id=${id}`;
};

/**
 * «Мои дела» по деньгам: запросы на долг и возвраты — главному менеджеру; сроки долгов — менеджеру
 * (за 3 дня и после срока) и главному менеджеру (просроченные); возвраты к выплате — кассе (№19, №53, №54).
 */
export function FinanceAttention({ me }: { me: Me }) {
  const { t, i18n } = useTranslation();
  const enabled = ['approvals.decide', 'orders.own', 'refunds.payout', 'refunds.approve'].some((p) => hasPermission(me, p as never));
  const q = useQuery({ queryKey: ['finance', 'attention'], queryFn: ({ signal }) => api.financeAttention(signal), enabled, refetchInterval: 60_000 });
  if (!enabled || !q.data) return null;
  const a = q.data;
  const nothing = !a.creditRequests.length && !a.refundRequests.length && !a.refundsToPay.length && !a.overdue.length && !a.dueSoon.length && !a.receivedToday.count;
  if (nothing) return null;
  return (
    <section className="panel" aria-labelledby="fa-title">
      <div className="ph">
        <h2 id="fa-title">{t('fin.att.title')}</h2>
      </div>
      {a.receivedToday.count > 0 && (
        <p className="pb day-line">
          {t('fin.att.received', { count: a.receivedToday.count })} <Money value={a.receivedToday.total} />
        </p>
      )}
      <ul className="items pad">
        {a.overdue.map((d) => (
          <li key={d.orderId} className="item wrap">
            <Icon name="alert" />
            <div className="item-main">
              <b className="bad-text">{t('fin.att.overdue', { number: d.number, sum: fmtSum(d.debt) })}</b>
              <span className="cl">
                {d.clientName} · {t('fin.overdueAt', { date: formatDateTime(d.dueAt, i18n.language) })}
              </span>
            </div>
            <button type="button" className="btn sm" onClick={() => open(d.orderId)}>
              {t('home.open')}
            </button>
          </li>
        ))}
        {a.dueSoon.map((d) => (
          <li key={d.orderId} className="item wrap">
            <Icon name="clock" />
            <div className="item-main">
              <b>{t('fin.att.dueSoon', { number: d.number, sum: fmtSum(d.debt) })}</b>
              <span className="cl">
                {d.clientName} · {t('fin.dueAt', { date: formatDateTime(d.dueAt, i18n.language) })}
              </span>
            </div>
            <button type="button" className="btn sm" onClick={() => open(d.orderId)}>
              {t('home.open')}
            </button>
          </li>
        ))}
        {a.creditRequests.map((c) => (
          <li key={c.orderId} className="item wrap">
            <Icon name="clock" />
            <div className="item-main">
              <b>{t('fin.att.credit', { number: c.number, sum: fmtSum(c.left) })}</b>
              <span className="cl">
                {c.clientName} · {t('fin.att.limitUse', { used: fmtSum(c.creditUsed), limit: fmtSum(c.creditLimit) })}
                {c.overdue ? ` · ${t('fin.overdueBadge')}` : ''}
              </span>
            </div>
            <button type="button" className="btn sm" onClick={() => open(c.orderId)}>
              {t('home.open')}
            </button>
          </li>
        ))}
        {a.refundRequests.map((r) => (
          <RefundRow key={r.id} r={r} me={me} clientId={r.clientId} />
        ))}
        {a.refundsToPay.map((r) => (
          <RefundRow key={r.id} r={r} me={me} clientId={r.clientId} />
        ))}
      </ul>
    </section>
  );
}
