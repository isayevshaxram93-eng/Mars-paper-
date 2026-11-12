import type { InvoiceCreated, OrderView } from '@mars/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, pdfUrl } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote } from '../../ui';
import { Money, fmtSum, newKey } from './parts';
import { RequisitesMissing } from './WaybillCard';

function PrintInvoice({ id, version, missing }: { id: string; version: number; missing?: readonly string[] }) {
  const { t } = useTranslation();
  // Только что оформленный счёт: список незаполненных реквизитов берётся из самого счёта.
  const q = useQuery({ queryKey: ['invoice', id, version], queryFn: ({ signal }) => api.invoice(id, version, signal), enabled: missing === undefined });
  const miss = missing ?? q.data?.missingRequisites;
  if (!miss) return null;
  if (miss.length) return <RequisitesMissing missing={miss} />;
  return (
    <div className="row-btns">
      {(['ru', 'uz-Latn'] as const).map((lang) => (
        <a key={lang} className="btn sm" href={`${pdfUrl(`/invoices/${id}/pdf`, lang)}&version=${version}`} target="_blank" rel="noopener">
          <Icon name="printer" />
          {lang === 'ru' ? t('mg.wb.printRu') : t('mg.wb.printUz')}
        </a>
      ))}
    </div>
  );
}

/** Счёт: версии (У9-4), остаток к оплате по заказам сейчас (У9-24), печать и отмена с причиной. */
export function InvoiceCard({ id }: { id: string }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const [version, setVersion] = useState<number | undefined>(undefined);
  const q = useQuery({ queryKey: ['invoice', id, version ?? 0], queryFn: ({ signal }) => api.invoice(id, version, signal) });
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const cancel = useMutation({
    mutationFn: () => api.cancelInvoice(id, reason.trim()),
    onSuccess: async () => {
      setCancelling(false);
      await Promise.all(['invoice', 'invoices'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
    },
  });
  const v = q.data;
  if (!v) return q.isError ? <ErrorNote error={q.error} /> : <p className="muted">{t('common.loading')}</p>;
  return (
    <div className="wb-card compact">
      <div className="wb-head">
        <div>
          <b className="wb-no">
            {v.number} · {t('mg.inv.versionN', { v: v.version })}
          </b>
          <span className="cl">
            {v.clientName} · {formatDateTime(v.createdAt, i18n.language)} · {v.createdBy}
          </span>
        </div>
        <span className={`badge ${v.status === 'active' ? 'ok' : ''}`}>
          <i aria-hidden="true" />
          {t(`mg.inv.status.${v.status}`)}
        </span>
      </div>
      <ul className="wb-lines">
        {v.money.map((m) => (
          <li key={m.orderId}>
            <span>
              <b>{m.number}</b> <span className="cl">· {t('mg.inv.paid', { sum: fmtSum(m.paid) })}</span>
            </span>
            <span className="num">
              <Money value={m.total} /> · {t('mg.inv.leftOf', { sum: fmtSum(m.left) })}
            </span>
          </li>
        ))}
      </ul>
      <p>
        {t('mg.inv.left')}: <b><Money value={v.left} /></b>
      </p>
      {v.status === 'cancelled' && v.cancelReason && <p className="cl">{t('mg.inv.cancelledWhy', { reason: v.cancelReason })}</p>}
      <PrintInvoice id={v.id} version={v.version} missing={v.missingRequisites} />
      {v.versions.length > 1 && (
        <div className="fld">
          <span className="lbl">{t('mg.inv.versions')}</span>
          <ul className="items">
            {v.versions.map((x) => (
              <li key={x.version} className="item">
                <button type="button" className="item-main rowlink-block" aria-pressed={x.version === v.version} onClick={() => setVersion(x.version)}>
                  <span>{t('mg.inv.versionLine', { v: x.version, at: formatDateTime(x.createdAt, i18n.language), reason: x.reason, sum: fmtSum(x.total) })}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {v.can.cancel && !cancelling && (
        <div className="row-btns">
          <button type="button" className="btn danger sm" onClick={() => setCancelling(true)}>
            {t('mg.inv.cancel')}
          </button>
        </div>
      )}
      {cancelling && (
        <div className="confirm-line">
          <div className="inp">
            <input autoFocus maxLength={300} placeholder={t('mg.inv.cancelReason')} aria-label={t('mg.inv.cancelReason')} value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          <div className="row-btns">
            <button type="button" className="btn sm danger" disabled={reason.trim().length < 3 || cancel.isPending} onClick={() => cancel.mutate()}>
              {t('mg.inv.cancel')}
            </button>
            <button type="button" className="btn quiet sm" onClick={() => setCancelling(false)}>
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}
      <ErrorNote error={cancel.error} />
    </div>
  );
}

/** Список счетов (заказа или клиента), каждый раскрывается карточкой. */
export function InvoiceList({ orderId, clientId }: { orderId?: string; clientId?: string }) {
  const { t, i18n } = useTranslation();
  const q = useQuery({ queryKey: ['invoices', orderId ?? '', clientId ?? ''], queryFn: ({ signal }) => api.invoices({ orderId, clientId }, signal) });
  const [open, setOpen] = useState<string | null>(null);
  if (!q.data?.length) return q.isSuccess && clientId ? <p className="muted small">{t('mg.inv.none')}</p> : null;
  return (
    <ul className="items">
      {q.data.map((r) => (
        <li key={r.id} className="item wrap">
          <button type="button" className="item-main rowlink-block" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>
            <b className={r.status === 'cancelled' ? 'struck' : undefined}>
              {r.number} · <Money value={r.total} />
            </b>
            <span className="cl">
              {r.orders.join(', ')} · {formatDateTime(r.createdAt, i18n.language)}
              {r.version > 1 && ` · ${t('mg.inv.versionN', { v: r.version })}`}
            </span>
          </button>
          <span className={`badge ${r.status === 'active' ? 'ok' : ''}`}>
            <i aria-hidden="true" />
            {t(`mg.inv.status.${r.status}`)}
          </span>
          {open === r.id && (
            <div className="item-full">
              <InvoiceCard id={r.id} />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Выставить счёт (У9-2, У9-24): этот заказ и, по желанию, другие заказы клиента. */
export function InvoiceForm({ order, onClose }: { order: OrderView; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const orders = useQuery({
    queryKey: ['orders', 'forInvoice', order.clientId],
    queryFn: async ({ signal }) => (await api.orders({ tab: 'all', clientId: order.clientId }, signal)).filter((o) => o.status !== 'cancelled'),
  });
  const existing = useQuery({ queryKey: ['invoices', '', order.clientId], queryFn: ({ signal }) => api.invoices({ clientId: order.clientId }, signal) });
  const [pick, setPick] = useState<string[]>([order.id]);
  const [key] = useState(newKey);
  const [done, setDone] = useState<InvoiceCreated | null>(null);
  const create = useMutation({
    mutationFn: () => api.createInvoice(pick, key),
    onSuccess: async (r) => {
      setDone(r);
      await Promise.all(['invoices', 'order'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
    },
  });
  const rows = (orders.data ?? []).filter((o) => o.status !== 'closed' || o.id === order.id || pick.includes(o.id));
  const numbers = new Map((orders.data ?? []).map((o) => [o.id, o.number]));
  // Предупреждение (У9-24): заказ уже есть в действующем счёте — оформить всё равно можно.
  const already = (existing.data ?? []).filter((i) => i.status === 'active' && i.orders.some((n) => pick.some((id) => numbers.get(id) === n)));
  if (done) {
    return (
      <div className="wb-form form">
        <p className="ok-note" role="status">
          <Icon name="check" />
          {t('mg.inv.created', { n: done.number })}
        </p>
        <PrintInvoice id={done.id} version={1} />
        <div className="row-btns">
          <button type="button" className="btn quiet sm" onClick={onClose}>
            {t('mg.wb.done')}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="wb-form form">
      <p className="cl">{t('mg.inv.lead')}</p>
      <fieldset className="wb-pick">
        <legend className="lbl">{t('mg.inv.pick')}</legend>
        {rows.map((o) => (
          <label key={o.id} className="check">
            <input type="checkbox" checked={pick.includes(o.id)} onChange={(e) => setPick((p) => (e.target.checked ? [...p, o.id] : p.filter((x) => x !== o.id)))} />
            <span>
              <b>{o.number}</b> <span className="cl">· {t(`orders.status.${o.status}`)} · </span>
              <Money value={o.total} />
            </span>
          </label>
        ))}
      </fieldset>
      {already.length > 0 && (
        <p className="note info">
          <Icon name="info" />
          <span>{t('mg.inv.already', { list: already.map((i) => `${i.number} (${i.orders.join(', ')})`).join('; ') })}</span>
        </p>
      )}
      <div className="row-btns">
        <button type="button" className="btn primary" disabled={!pick.length || create.isPending} onClick={() => create.mutate()}>
          <Icon name="file" />
          {t('mg.inv.create')}
        </button>
        <button type="button" className="btn quiet" onClick={onClose}>
          {t('common.cancel')}
        </button>
      </div>
      <ErrorNote error={create.error} />
    </div>
  );
}
