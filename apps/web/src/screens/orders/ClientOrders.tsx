import { hasPermission, type Me } from '@mars/shared';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote } from '../../ui';
import { Money, StatusTrack } from './parts';

/** История заказов клиента и «Новый заказ» (№85). Повтор — кнопкой в карточке заказа. */
export function ClientOrders({ me, clientId, canOrder }: { me: Me; clientId: string; canOrder: boolean }) {
  const { t, i18n } = useTranslation();
  const enabled = hasPermission(me, 'orders.all') || hasPermission(me, 'orders.own');
  const q = useQuery({ queryKey: ['orders', { tab: 'all', clientId }], queryFn: ({ signal }) => api.orders({ tab: 'all', clientId }, signal), enabled });
  if (!enabled) return null;
  return (
    <>
      {canOrder && (
        <div className="row-btns">
          <a className="btn" href={`#/orders?new=${clientId}`}>
            <Icon name="plus" />
            {t('orders.new')}
          </a>
        </div>
      )}
      <ErrorNote error={q.error} />
      {q.isSuccess && q.data.length === 0 && <p className="muted small">{t('orders.clientEmpty')}</p>}
      <ul className="items">
        {q.data?.slice(0, 20).map((o) => (
          <li key={o.id} className="item wrap">
            <div className="item-main">
              <a href={`#/orders?id=${o.id}`}>
                <b>{o.number}</b>
              </a>
              <span className="cl">
                {formatDateTime(o.createdAt, i18n.language)} · {o.items}
              </span>
            </div>
            <span className="num">
              <Money value={o.total} />
            </span>
            <div className="item-full">
              <StatusTrack status={o.status} />
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}
