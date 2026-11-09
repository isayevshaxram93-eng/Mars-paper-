import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type IssueOrder } from '../../api';
import { Icon } from '../../icons';
import { ErrorNote } from '../../ui';
import { fmtKg } from '../stock/StockTab';
import { fmtSum } from './parts';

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

function IssueItem({ o }: { o: IssueOrder }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const open = o.lines.filter((l) => l.state === 'open');
  const [pick, setPick] = useState<string[]>(open.map((l) => l.id));
  const [swapping, setSwapping] = useState<string | null>(null);
  const issue = useMutation({
    mutationFn: () => api.issueOrder(o.id, pick),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['ordersToIssue'] });
      await qc.invalidateQueries({ queryKey: ['stock'] });
    },
    onError: () => void qc.invalidateQueries({ queryKey: ['ordersToIssue'] }),
  });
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
        {o.lines.map((l) => (
          <li key={l.id}>
            <label className="check">
              <input
                type="checkbox"
                disabled={l.state !== 'open'}
                checked={l.state === 'open' && pick.includes(l.id)}
                onChange={(e) => setPick((p) => (e.target.checked ? [...p, l.id] : p.filter((x) => x !== l.id)))}
              />
              <span>
                <b>
                  {l.label} · {l.format}
                </b>
                <span className="cl">
                  {' '}
                  {l.kind === 'sheets' || l.sheet
                    ? `${l.sheet} ${t('catalog.cm')} · ${t('orders.sheetsN', { count: l.sheets ?? 0, n: fmtSum(l.sheets ?? 0) })} · ${fmtKg(l.weightKg ?? 0)} ${t('stock.kg')}`
                    : `${l.units.map((u) => `${u.number} (${fmtKg(u.weightKg)})`).join(', ')} = ${fmtKg(l.weightKg ?? 0)} ${t('stock.kg')}`}
                  {l.state === 'issued' ? ` · ${t('orders.issue.done')}` : ''}
                </span>
              </span>
            </label>
            {l.kind !== 'sheets' && l.state === 'open' && swapping !== l.id && (
              <button type="button" className="btn quiet sm" onClick={() => setSwapping(l.id)}>
                {l.kind === 'packs' ? t('orders.issue.swapPack') : t('orders.issue.swapRoll')}
              </button>
            )}
            {swapping === l.id && <Swap order={o} line={l} onDone={() => setSwapping(null)} />}
          </li>
        ))}
      </ul>
      <ErrorNote error={issue.error} />
      <div className="item-full row-btns">
        <button type="button" className="btn sm" disabled={!pick.length || issue.isPending || (o.wholeOnly && pick.length !== open.length)} onClick={() => issue.mutate()}>
          <Icon name="truck" />
          {pick.length === open.length ? t('orders.issue.issueAll') : t('orders.issue.issuePart', { count: pick.length })}
        </button>
      </div>
    </li>
  );
}

/**
 * Выдача заказов складом (Р-06, №76–77): целиком или частями, с заменой рулона на другой того же
 * формата (З6-5). Деньги склад не видит. Проверка оплаты появится на Шаге «Финансы».
 */
export function IssueOrders() {
  const { t } = useTranslation();
  const q = useQuery({ queryKey: ['ordersToIssue'], queryFn: ({ signal }) => api.ordersToIssue(signal), refetchInterval: 30_000 });
  return (
    <>
      <p className="pb muted small rules">{t('orders.issue.lead')}</p>
      <ErrorNote error={q.error} />
      {q.isSuccess && q.data.length === 0 && <p className="pb muted">{t('orders.issue.empty')}</p>}
      <ul className="items pad">
        {q.data?.map((o) => (
          <IssueItem key={`${o.id}-${o.lines.map((l) => l.state + l.units.map((u) => u.id).join()).join()}`} o={o} />
        ))}
      </ul>
    </>
  );
}
