import { type Me, type OrderRow, type OrderView } from '@mars/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type OrdersTab } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote } from '../../ui';
import { OrderCard } from './OrderCard';
import { OrderForm } from './OrderForm';
import { Money, OrderFlags, StatusTrack } from './parts';

export type OrdersPanel =
  | { kind: 'none' }
  | { kind: 'view'; id: string }
  | { kind: 'new'; client: { id: string; name: string } | null; repeat: OrderView | null }
  | { kind: 'edit'; order: OrderView };

/** Ссылки из карточки клиента и «Моих дел»: #/orders?id=<заказ>, #/orders?new=<клиент>. */
export function panelFromHash(): OrdersPanel {
  const p = new URLSearchParams(window.location.hash.split('?')[1] ?? '');
  if (p.get('id')) return { kind: 'view', id: p.get('id')! };
  if (p.get('new')) return { kind: 'new', client: { id: p.get('new')!, name: '' }, repeat: null };
  return { kind: 'none' };
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

function Row({ r, selected, onOpen }: { r: OrderRow; selected: boolean; onOpen: () => void }) {
  const { t, i18n } = useTranslation();
  return (
    <tr className={`click${selected ? ' sel' : ''}`} onClick={onOpen}>
      <td>
        <button
          type="button"
          className="rowlink"
          aria-current={selected ? 'true' : undefined}
          onClick={(e) => {
            e.stopPropagation();
            onOpen();
          }}
        >
          {r.number}
        </button>
        <span className="cl sub">
          {r.clientName} · {formatDateTime(r.createdAt, i18n.language)}
        </span>
        <span className="oflags">
          <OrderFlags urgent={r.urgent} approval={r.approval} expired={r.reserveExpired} shortage={r.shortage} />
        </span>
      </td>
      <td className="cl hm">{r.items}</td>
      <td className="num">
        <Money value={r.total} />
      </td>
      <td className="otrack">
        <StatusTrack status={r.status} />
      </td>
    </tr>
  );
}

/**
 * Экран 4 «Заказы» (ТЗ 1.1, раздел 6): слева — список, справа — карточка или форма.
 * Менеджер видит свои заказы, владелец и главный менеджер — все (раздел 8).
 */
export function OrdersScreen({ me, panel, setPanel }: { me: Me; panel: OrdersPanel; setPanel: (p: OrdersPanel) => void }) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<OrdersTab>('active');
  const [search, setSearch] = useState('');
  const q = useDebounced(search, 250);
  const params = { tab, q: q.trim() || undefined };
  const list = useQuery({
    queryKey: ['orders', params],
    queryFn: ({ signal }) => api.orders(params, signal),
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  });
  useEffect(() => {
    if (panel.kind !== 'none') window.scrollTo({ top: 0 });
  }, [panel]);
  // Адрес повторяет открытый заказ: после обновления страницы открыт тот же заказ, а не снова форма.
  useEffect(() => {
    const want = panel.kind === 'view' ? `#/orders?id=${panel.id}` : panel.kind === 'none' ? '#/orders' : null;
    if (want && window.location.hash !== want) window.history.replaceState(null, '', want);
  }, [panel]);
  const rows = list.data ?? [];
  const selected = panel.kind === 'view' ? panel.id : null;
  const tabs: OrdersTab[] = ['active', 'ready', 'done', 'cancelled'];

  // Форма заказа — во всю ширину рабочей области (прототип: экран «Новый заказ»).
  if (panel.kind === 'new' || panel.kind === 'edit') {
    return (
      <div className="order-wide">
        {panel.kind === 'new' ? (
          <OrderForm
            key={`new-${panel.repeat?.id ?? panel.client?.id ?? ''}`}
            me={me}
            order={null}
            repeat={panel.repeat}
            client={panel.client}
            onDone={(id) => setPanel({ kind: 'view', id })}
            onCancel={() => setPanel({ kind: 'none' })}
          />
        ) : (
          <OrderForm
            key={`edit-${panel.order.id}`}
            me={me}
            order={panel.order}
            repeat={null}
            client={null}
            onDone={(id) => setPanel({ kind: 'view', id })}
            onCancel={() => setPanel({ kind: 'view', id: panel.order.id })}
          />
        )}
      </div>
    );
  }

  return (
    <div className={`cols side clients orders${panel.kind !== 'none' ? ' has-card' : ''}`}>
      <section className="panel list-panel" aria-label={t('nav.orders')}>
        <div className="toolbar">
          <label className="search">
            <Icon name="search" />
            <input
              type="search"
              placeholder={t('orders.search')}
              aria-label={t('orders.search')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              autoComplete="off"
            />
          </label>
        </div>
        <div className="filters" role="group">
          {tabs.map((x) => (
            <button key={x} type="button" className="chip" aria-pressed={tab === x} onClick={() => setTab(x)}>
              {t(`orders.tabs.${x}`)}
            </button>
          ))}
        </div>
        {list.isPending && <p className="pb muted">{t('common.loading')}</p>}
        {list.isError && (
          <div className="pb">
            <ErrorNote error={list.error} />
          </div>
        )}
        {list.isSuccess && rows.length === 0 && <p className="pb muted">{q ? t('orders.emptySearch') : t('orders.empty')}</p>}
        {rows.length > 0 && (
          <table className="rt orders-t" aria-busy={list.isFetching}>
            <thead>
              <tr>
                <th>{t('orders.cols.order')}</th>
                <th className="hm">{t('orders.cols.items')}</th>
                <th className="num">{t('orders.cols.sum')}</th>
                <th>{t('orders.cols.status')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <Row key={r.id} r={r} selected={r.id === selected} onOpen={() => setPanel({ kind: 'view', id: r.id })} />
              ))}
            </tbody>
          </table>
        )}
      </section>
      <div className="side-col">
        {panel.kind === 'view' && (
          <OrderCard
            key={panel.id}
            id={panel.id}
            onBack={() => setPanel({ kind: 'none' })}
            onEdit={(o) => setPanel({ kind: 'edit', order: o })}
            onRepeat={(o) => setPanel({ kind: 'new', client: { id: o.clientId, name: o.clientName }, repeat: o })}
          />
        )}
        {panel.kind === 'none' && (
          <section className="panel empty-side">
            <p className="pb muted">{t('orders.pickHint')}</p>
          </section>
        )}
      </div>
    </div>
  );
}
