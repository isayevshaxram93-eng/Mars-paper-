import { hasPermission, type Me } from '@mars/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote } from '../../ui';
import { fmtKg } from '../stock/StockTab';
import { Money } from './parts';

const open = (id: string) => {
  window.location.hash = `/orders?id=${id}`;
};

/**
 * «Мои дела» по заказам (ТЗ 1.1, экран 2; З6-1, З6-4): главный менеджер видит согласования,
 * просроченные резервы с кнопками «Продлить» и нехватку бумаги; менеджер — свои просрочки и отказы.
 */
export function OrdersAttention({ me }: { me: Me }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const enabled = hasPermission(me, 'orders.all') || hasPermission(me, 'orders.own');
  const q = useQuery({ queryKey: ['ordersAttention'], queryFn: ({ signal }) => api.ordersAttention(signal), enabled, refetchInterval: 60_000 });
  const decide = hasPermission(me, 'approvals.decide');
  const extend = useMutation({
    mutationFn: ({ id, days }: { id: string; days: number }) => api.extendOrder(id, days),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['ordersAttention'] });
      await qc.invalidateQueries({ queryKey: ['orders'] });
    },
  });
  if (!enabled || !q.data) return null;
  const a = q.data;
  const nothing = !a.approvals.length && !a.expired.length && !a.shortages.length && !a.rejected && !a.legacy.length && !a.cancelling.length;
  if (nothing) return null;
  return (
    <section className="panel" aria-labelledby="oa-title">
      <div className="ph">
        <h2 id="oa-title">{t('orders.att.title')}</h2>
      </div>
      <ErrorNote error={extend.error} />
      <ul className="items pad">
        {a.shortages.map((s) => (
          <li key={`${s.label}-${s.format}`} className="item wrap">
            <Icon name="alert" />
            <div className="item-main">
              <b className="bad-text">{t('orders.att.shortage', { kg: fmtKg(s.shortageKg) })}</b>
              <span>
                {s.label} · {s.format}
              </span>
              <span className="cl">{t('orders.att.shortageLead')}</span>
            </div>
            <div className="item-full row-btns">
              {s.orders.map((o) => (
                <button key={o.orderId} type="button" className="btn quiet sm" onClick={() => open(o.orderId)}>
                  {o.number} · {fmtKg(o.shortageKg)} {t('stock.kg')}
                </button>
              ))}
            </div>
          </li>
        ))}
        {a.approvals.filter((r) => r.kind !== ('credit' as string)).map((r) => (
          <li key={`${r.orderId}-${r.kind}`} className="item wrap">
            <Icon name="clock" />
            <div className="item-main">
              <b>{r.kind === 'price' ? t('orders.att.price', { number: r.number }) : r.kind === 'close' ? t('mg.att.close', { number: r.number }) : t('orders.att.change', { number: r.number })}</b>
              <span className="cl">
                {r.clientName} · {r.managerName ?? '—'} · <Money value={r.total} />
              </span>
              {r.reason && <span className="cl">{r.reason}</span>}
            </div>
            <button type="button" className="btn sm" onClick={() => open(r.orderId)}>
              {t('home.open')}
            </button>
          </li>
        ))}
        {a.expired.map((r) => (
          <li key={r.orderId} className="item wrap">
            <Icon name="clock" />
            <div className="item-main">
              <b className="bad-text">{t('orders.att.expired', { number: r.number })}</b>
              <span className="cl">
                {r.clientName} · {r.managerName ?? '—'} · {fmtKg(r.reservedKg)} {t('stock.kg')} ·{' '}
                {t('orders.att.since', { date: formatDateTime(r.reserveUntil, i18n.language) })}
              </span>
            </div>
            <div className="item-full row-btns">
              {decide && <span className="cl ext-label">{t('warehouse.issue.extendLabel')}</span>}
              {decide &&
                [1, 3, 7].map((d) => (
                  <button key={d} type="button" className="btn quiet sm" disabled={extend.isPending} onClick={() => extend.mutate({ id: r.orderId, days: d })}>
                    {t('orders.days', { count: d })}
                  </button>
                ))}
              <button type="button" className="btn sm" onClick={() => open(r.orderId)}>
                {t('home.open')}
              </button>
            </div>
          </li>
        ))}
        {a.cancelling.map((r) => (
          <li key={`cancelling-${r.orderId}`} className="item wrap">
            <Icon name={r.ready ? 'check' : 'clock'} />
            <div className="item-main">
              <b>{t(r.kind === 'close' ? 'orders.att.closing' : 'orders.att.cancelling', { number: r.number })}</b>
              <span className="cl">
                {r.clientName} · {t(r.ready ? (r.kind === 'close' ? 'orders.att.closingReady' : 'orders.att.cancellingReady') : 'orders.att.cancellingWait')}
              </span>
            </div>
            <button type="button" className="btn sm" onClick={() => open(r.orderId)}>
              {t('home.open')}
            </button>
          </li>
        ))}
        {a.legacy.map((r) => (
          <li key={`legacy-${r.orderId}`} className="item wrap">
            <Icon name="info" />
            <div className="item-main">
              <b>{t('orders.att.legacy', { number: r.number })}</b>
              <span className="cl">
                {r.clientName} · <Money value={r.total} /> · {t(`orders.att.legacyWhy.${r.reason}`)}
              </span>
            </div>
            <button type="button" className="btn sm" onClick={() => open(r.orderId)}>
              {t('home.open')}
            </button>
          </li>
        ))}
        {a.rejected > 0 && (
          <li className="item">
            <span className="att-n">{a.rejected}</span>
            <div className="item-main">
              <span>{t('orders.att.rejected')}</span>
            </div>
            <button type="button" className="btn quiet sm" onClick={() => (window.location.hash = '/orders')}>
              {t('home.open')}
            </button>
          </li>
        )}
      </ul>
    </section>
  );
}
