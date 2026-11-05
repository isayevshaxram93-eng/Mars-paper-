import { INACTIVE_DAYS, formatPhone, hasPermission, type ClientRow, type InactiveDays, type ManagerRef, type Me } from '@mars/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote } from '../../ui';
import { AccessGrants, AccessRequests } from './AccessPanel';
import { ClientCardView } from './ClientCard';
import { ClientForm } from './ClientForm';

export type ClientsPanel = { kind: 'none' } | { kind: 'view'; id: string } | { kind: 'create' };
type Filter = 'all' | 'pending' | 'requests' | InactiveDays;

/** Фильтр из адреса: #/clients?f=pending — ссылки с «Моих дел». */
function filterFromHash(): Filter {
  const f = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('f');
  if (f === 'pending' || f === 'requests') return f;
  const n = Number(f);
  return (INACTIVE_DAYS as readonly number[]).includes(n) ? (n as InactiveDays) : 'all';
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

function Row({
  r,
  manage,
  inactiveMode,
  selected,
  checked,
  onOpen,
  onCheck,
}: {
  r: ClientRow;
  manage: boolean;
  inactiveMode: boolean;
  selected: boolean;
  checked: boolean;
  onOpen: () => void;
  onCheck: (v: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const note = r.access !== 'own' && r.access !== 'all' ? t(`clients.access.${r.access}`) : null;
  return (
    <tr className={`click${selected ? ' sel' : ''}`} onClick={onOpen}>
      {manage && (
        <td className="ck" onClick={(e) => e.stopPropagation()}>
          <input type="checkbox" aria-label={r.name} checked={checked} disabled={r.status !== 'active'} onChange={(e) => onCheck(e.target.checked)} />
        </td>
      )}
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
          {r.name}
        </button>
        <span className="cl sub">
          {formatPhone(r.phone)}
          {note ? ` · ${note}` : ''}
        </span>
      </td>
      {manage && <td className="cl-m">{r.manager?.fullName ?? '—'}</td>}
      <td className="cl-r">
        {r.status !== 'active' ? (
          <span className={`badge ${r.status === 'pending' ? 'wait' : 'bad'}`}>
            <i aria-hidden="true" />
            {t(`clients.status.${r.status}`)}
          </span>
        ) : inactiveMode ? (
          <>
            <span className="warn-text">{t('clients.days', { count: r.daysInactive ?? 0 })}</span>
            {r.lastCall && <span className="cl sub">{t(`clients.calls.results.${r.lastCall.result}`)}</span>}
          </>
        ) : r.lastPurchaseAt ? (
          <span className="cl">{formatDateTime(r.lastPurchaseAt, i18n.language)}</span>
        ) : (
          <span className="cl">{t('clients.noPurchases')}</span>
        )}
      </td>
    </tr>
  );
}

/** Массовая передача выбранных клиентов (№26: при увольнении — одному или нескольким коллегам). */
function BulkBar({ ids, managers, onDone, onClear }: { ids: string[]; managers: ManagerRef[]; onDone: () => void; onClear: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [to, setTo] = useState('');
  const go = useMutation({
    mutationFn: () => api.transferClients(ids, to),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['clients'] });
      await qc.invalidateQueries({ queryKey: ['client'] });
      onDone();
    },
  });
  return (
    <div className="bulk" role="region" aria-label={t('clients.transfer.title')}>
      <b>{t('clients.transfer.selected', { count: ids.length })}</b>
      <div className="inp">
        <select aria-label={t('clients.transfer.to')} value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">{t('clients.transfer.to')}</option>
          {managers.map((m) => (
            <option key={m.id} value={m.id}>
              {m.fullName}
            </option>
          ))}
        </select>
      </div>
      <button type="button" className="btn sm" disabled={!to || go.isPending} onClick={() => go.mutate()}>
        {t('clients.transfer.action')}
      </button>
      <button type="button" className="btn quiet sm" onClick={onClear}>
        {t('clients.transfer.clear')}
      </button>
      <ErrorNote error={go.error} />
    </div>
  );
}

/**
 * Экран 3 «Клиенты». Слева — поиск и список, справа — карточка.
 * Менеджер видит своих клиентов, владелец и главный менеджер — всех (ТЗ 1.1, раздел 8).
 */
export function ClientsScreen({ me, panel, setPanel }: { me: Me; panel: ClientsPanel; setPanel: (p: ClientsPanel) => void }) {
  const { t } = useTranslation();
  const manage = hasPermission(me, 'clients.all');
  const [filter, setFilter] = useState<Filter>(filterFromHash);
  const [search, setSearch] = useState('');
  const [managerId, setManagerId] = useState('');
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const q = useDebounced(search, 250);
  const side = useRef<HTMLDivElement>(null);

  const params = {
    q: q.trim() || undefined,
    view: filter === 'pending' ? 'pending' : filter === 'requests' ? 'mine_requests' : 'all',
    inactive: typeof filter === 'number' ? filter : undefined,
    managerId: manage && managerId ? managerId : undefined,
  };
  const list = useQuery({
    queryKey: ['clients', params],
    queryFn: ({ signal }) => api.clients(params, signal),
    placeholderData: keepPreviousData,
  });
  const summary = useQuery({ queryKey: ['clientsSummary'], queryFn: ({ signal }) => api.clientsSummary(signal) });
  const managers = useQuery({ queryKey: ['clientManagers'], queryFn: ({ signal }) => api.clientManagers(signal), enabled: manage });
  const mgrs = managers.data ?? [];

  useEffect(() => setChecked(new Set()), [filter, q, managerId]);
  useEffect(() => {
    if (panel.kind !== 'none') {
      setNotice(null);
      window.scrollTo({ top: 0 });
    }
  }, [panel]);

  const rows = list.data?.rows ?? [];
  const selectedId = panel.kind === 'view' ? panel.id : null;
  const inactiveMode = typeof filter === 'number';
  const open = (id: string) => setPanel({ kind: 'view', id });

  const chips: Array<[Filter, string, number?]> = [
    ['all', manage ? t('clients.filters.all') : t('clients.filters.mine')],
    ...INACTIVE_DAYS.map((d) => [d, t('clients.filters.inactive', { days: d })] as [Filter, string]),
    manage
      ? (['pending', t('clients.filters.pending'), summary.data?.pendingToConfirm] as [Filter, string, number?])
      : (['requests', t('clients.filters.requests'), summary.data?.pendingMine] as [Filter, string, number?]),
  ];

  const emptyText = q ? t('clients.emptySearch') : inactiveMode ? t('clients.emptyInactive') : t('clients.empty');

  return (
    <div className={`cols side clients${panel.kind !== 'none' ? ' has-card' : ''}`}>
      <section className="panel list-panel" aria-label={t('nav.clients')}>
        <div className="toolbar">
          <label className="search">
            <Icon name="search" />
            <input
              type="search"
              placeholder={t('clients.search')}
              aria-label={t('clients.search')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              autoComplete="off"
            />
          </label>
          {manage && (
            <div className="inp mgr-filter">
              <select aria-label={t('clients.managerFilter')} value={managerId} onChange={(e) => setManagerId(e.target.value)}>
                <option value="">{t('clients.allManagers')}</option>
                {mgrs.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.fullName}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
        <div className="filters" role="group">
          {chips.map(([f, label, n]) => (
            <button key={String(f)} type="button" className="chip" aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {label}
              {n ? <span className="chip-n">{n}</span> : null}
            </button>
          ))}
        </div>
        {manage && checked.size > 0 && (
          <BulkBar
            ids={[...checked]}
            managers={mgrs}
            onClear={() => setChecked(new Set())}
            onDone={() => {
              setNotice(t('clients.transfer.done', { count: checked.size }));
              setChecked(new Set());
            }}
          />
        )}
        {notice && <p className="ok-note pad-x">{notice}</p>}
        {list.isPending && <p className="pb muted">{t('common.loading')}</p>}
        {list.isError && (
          <div className="pb">
            <ErrorNote error={list.error} />
          </div>
        )}
        {list.isSuccess && rows.length === 0 && <p className="pb muted">{emptyText}</p>}
        {rows.length > 0 && (
          <table className="rt" aria-busy={list.isFetching}>
            <thead>
              <tr>
                {manage && (
                  <th className="ck">
                    <input
                      type="checkbox"
                      aria-label={t('clients.transfer.selectAll')}
                      checked={rows.filter((r) => r.status === 'active').every((r) => checked.has(r.id)) && checked.size > 0}
                      onChange={(e) => setChecked(e.target.checked ? new Set(rows.filter((r) => r.status === 'active').map((r) => r.id)) : new Set())}
                    />
                  </th>
                )}
                <th>{t('clients.cols.client')}</th>
                {manage && <th className="cl-m">{t('clients.cols.manager')}</th>}
                <th className="cl-r">{inactiveMode ? t('clients.cols.inactive') : t('clients.cols.purchase')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <Row
                  key={r.id}
                  r={r}
                  manage={manage}
                  inactiveMode={inactiveMode}
                  selected={r.id === selectedId}
                  checked={checked.has(r.id)}
                  onOpen={() => open(r.id)}
                  onCheck={(v) =>
                    setChecked((cur) => {
                      const next = new Set(cur);
                      if (v) next.add(r.id);
                      else next.delete(r.id);
                      return next;
                    })
                  }
                />
              ))}
            </tbody>
          </table>
        )}
        {list.data?.truncated && <p className="pb muted small">{t('clients.truncated')}</p>}
      </section>

      <div className="side-col" ref={side}>
        {panel.kind === 'create' && (
          <ClientForm
            manage={manage}
            managers={mgrs}
            onCancel={() => setPanel({ kind: 'none' })}
            onSaved={(id, status) => {
              if (status === 'pending') setFilter('requests');
              open(id);
            }}
            onOpen={open}
          />
        )}
        {panel.kind === 'view' && (
          <ClientCardView key={panel.id} id={panel.id} managers={mgrs} onBack={() => setPanel({ kind: 'none' })} onOpen={open} />
        )}
        {panel.kind === 'none' && (
          <div className="stack">
            {manage && <AccessRequests onOpen={open} />}
            {manage && <AccessGrants managers={mgrs} clients={rows} />}
            {!manage && (
              <section className="panel empty-side">
                <p className="pb muted">{t('clients.pickHint')}</p>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
