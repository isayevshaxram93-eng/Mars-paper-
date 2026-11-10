import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type IssueOrder } from '../../api';
import { ErrorNote } from '../../ui';
import { fmtKg } from '../stock/StockTab';
import { fmtSum } from './parts';
import { WaybillCard } from './WaybillCard';

/** Замена рулона перед выдачей (З6-5): на другой свободный того же формата. */
function Swap({ order, line, onDone }: { order: IssueOrder; line: IssueOrder['lines'][number]; onDone: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [from, setFrom] = useState(line.units[0]?.id ?? '');
  const [to, setTo] = useState('');
  const stock = useQuery({
    queryKey: ['stock', 'swap', line.productId, line.formatId],
    queryFn: async ({ signal }) => {
      const all = [...(await api.stock('roll_paper', signal)), ...(await api.stock('laminate', signal)), ...(await api.stock('china_sheets', signal))];
      return all.find((r) => r.productId === line.productId && r.formatId === line.formatId)?.units.filter((u) => u.state === 'free') ?? [];
    },
  });
  const swap = useMutation({
    mutationFn: () => api.swapUnit(order.id, line.id, from, to),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['ordersToIssue'] });
      await qc.invalidateQueries({ queryKey: ['stock'] });
      onDone();
    },
  });
  const free = stock.data ?? [];
  return (
    <div className="swap">
      <div className="grid2">
        <div className="fld">
          <label htmlFor={`sf-${line.id}`}>{t('orders.issue.swapFrom')}</label>
          <div className="inp">
            <select id={`sf-${line.id}`} value={from} onChange={(e) => setFrom(e.target.value)}>
              {line.units.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.number} · {fmtKg(u.weightKg)} {t('stock.kg')}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="fld">
          <label htmlFor={`st-${line.id}`}>{t('orders.issue.swapTo')}</label>
          <div className="inp">
            <select id={`st-${line.id}`} value={to} onChange={(e) => setTo(e.target.value)}>
              <option value="">{free.length ? t('orders.form.pick') : t('orders.issue.noFree')}</option>
              {free.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.number} · {fmtKg(u.weightKg)} {t('stock.kg')}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>
      <ErrorNote error={swap.error} />
      <div className="row-btns">
        <button type="button" className="btn sm" disabled={!from || !to || swap.isPending} onClick={() => swap.mutate()}>
          {t('orders.issue.swap')}
        </button>
        <button type="button" className="btn quiet sm" onClick={onDone}>
          {t('common.cancel')}
        </button>
      </div>
    </div>
  );
}

/** Готовый заказ без накладной: склад видит товар и может заменить рулон до оформления накладной (У9-19). */
function ReadyItem({ o }: { o: IssueOrder }) {
  const { t } = useTranslation();
  const [swapping, setSwapping] = useState<string | null>(null);
  const open = o.lines.filter((l) => l.state === 'open' && !o.inWaybill.includes(l.id));
  if (!open.length) return null;
  return (
    <li className="item wrap issue-item">
      <div className="item-main">
        <b>
          {o.number} · {o.clientName}
        </b>
        <span className="cl">
          {t('orders.card.manager', { name: o.managerName ?? '—' })}
          {o.urgent ? ` · ${t('orders.urgent')}` : ''}
          {o.status === 'partially_issued' ? ` · ${t('orders.status.partially_issued')}` : ''}
        </span>
      </div>
      <span className={o.issueAllowed ? 'badge ok' : 'badge bad'}>
        <i aria-hidden="true" />
        {o.issueAllowed ? t('fin.issueYes') : t('fin.issueNotPaid')}
      </span>
      {o.wholeOnly && <p className="item-full cl">{t('fin.wholeOnly')}</p>}
      <ul className="item-full issue-lines">
        {open.map((l) => (
          <li key={l.id}>
            <span>
              <b>
                {l.label} · {l.format}
              </b>
              <span className="cl">
                {' '}
                {l.kind === 'sheets' || l.sheet
                  ? `${l.sheet} ${t('catalog.cm')} · ${t('orders.sheetsN', { count: l.sheets ?? 0, n: fmtSum(l.sheets ?? 0) })} · ${fmtKg(l.weightKg ?? 0)} ${t('stock.kg')}`
                  : `${l.units.map((u) => `${u.number} (${fmtKg(u.weightKg)})`).join(', ')} = ${fmtKg(l.weightKg ?? 0)} ${t('stock.kg')}`}
              </span>
            </span>
            {l.kind !== 'sheets' && swapping !== l.id && (
              <button type="button" className="btn quiet sm" onClick={() => setSwapping(l.id)}>
                {l.kind === 'packs' ? t('orders.issue.swapPack') : t('orders.issue.swapRoll')}
              </button>
            )}
            {swapping === l.id && <Swap order={o} line={l} onDone={() => setSwapping(null)} />}
          </li>
        ))}
      </ul>
    </li>
  );
}

/**
 * Выдача (Р-06, У9-5): склад выдаёт только по накладной, которую оформил менеджер. «Выдано» — с
 * отметкой «Подписанный экземпляр получен»; несовпадение — «Вернуть менеджеру». Деньги склад не видит.
 */
export function IssueOrders() {
  const { t } = useTranslation();
  const wbs = useQuery({ queryKey: ['waybills', 'open'], queryFn: ({ signal }) => api.waybills({ status: 'open' }, signal), refetchInterval: 30_000 });
  const q = useQuery({ queryKey: ['ordersToIssue'], queryFn: ({ signal }) => api.ordersToIssue(signal), refetchInterval: 30_000 });
  const [open, setOpen] = useState<string | null>(null);
  const drafts = (wbs.data ?? []).filter((w) => w.status === 'draft');
  const ready = (q.data ?? []).filter((o) => o.lines.some((l) => l.state === 'open' && !o.inWaybill.includes(l.id)));
  return (
    <>
      <h3 className="list-h">{t('mg.wb.toIssue')}</h3>
      <ErrorNote error={wbs.error} />
      {wbs.isSuccess && drafts.length === 0 && <p className="pb muted">{t('mg.wb.toIssueEmpty')}</p>}
      <ul className="items pad">
        {drafts.map((w) => (
          <li key={w.id} className="item wrap">
            <button type="button" className="item-main rowlink-block" aria-expanded={open === w.id} onClick={() => setOpen(open === w.id ? null : w.id)}>
              <b>
                {w.number} · {w.clientName}
              </b>
              <span className="cl">
                {w.orders.join(', ')} · {w.driverName}, {w.driverPlate} · {fmtKg(w.totalKg)} {t('stock.kg')}
              </span>
            </button>
            {w.blocked ? (
              <span className="badge bad">
                <i aria-hidden="true" />
                {t('fin.issueNotPaid')}
              </span>
            ) : (
              <span className="badge wait">
                <i aria-hidden="true" />
                {t('mg.wb.status.draft')}
              </span>
            )}
            {open === w.id && (
              <div className="item-full">
                <WaybillCard id={w.id} compact />
              </div>
            )}
          </li>
        ))}
      </ul>
      <h3 className="list-h">{t('mg.wb.readyOrders')}</h3>
      <p className="pb muted small rules">{t('mg.wb.readyLead')}</p>
      <ErrorNote error={q.error} />
      {q.isSuccess && ready.length === 0 && <p className="pb muted">{t('orders.issue.empty')}</p>}
      <ul className="items pad">
        {ready.map((o) => (
          <ReadyItem key={`${o.id}-${o.lines.map((l) => l.state + l.units.map((u) => u.id).join()).join()}`} o={o} />
        ))}
      </ul>
    </>
  );
}
