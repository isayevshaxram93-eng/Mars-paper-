import { hasPermission, type Me, type Screen } from '@mars/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { Icon } from '../../icons';
import { fmtSum } from './parts';
import { WaybillCard } from './WaybillCard';

/**
 * «Мои дела» по накладным (У9-18…У9-20, У9-7): возвраты складом и блокировки выдачи — тем, кто
 * оформлял, и ГМ (нет товара, повреждён); корректировки — ГМ; накладные к выдаче — складу.
 */
export function DocsAttention({ me, go }: { me: Me; go: (s: Screen, q?: string) => void }) {
  const { t } = useTranslation();
  const enabled = ['orders.all', 'orders.own', 'issue.goods', 'approvals.decide'].some((p) => hasPermission(me, p as never));
  const q = useQuery({ queryKey: ['waybillAttention'], queryFn: ({ signal }) => api.waybillAttention(signal), enabled, refetchInterval: 60_000 });
  const [open, setOpen] = useState<string | null>(null);
  const a = q.data;
  if (!enabled || !a || a.returned.length + a.blocked.length + a.corrections.length + a.toIssue === 0) return null;
  const row = (id: string, text: string, sub: string | null) => (
    <li key={id} className="item wrap">
      <Icon name="alert" />
      <button type="button" className="item-main rowlink-block" aria-expanded={open === id} onClick={() => setOpen(open === id ? null : id)}>
        <b>{text}</b>
        {sub && <span className="cl">{sub}</span>}
      </button>
      {open === id && (
        <div className="item-full">
          <WaybillCard id={id} compact />
        </div>
      )}
    </li>
  );
  return (
    <section className="panel" aria-labelledby="da-title">
      <div className="ph">
        <h2 id="da-title">{t('mg.att.title')}</h2>
      </div>
      <ul className="items pad">
        {a.toIssue > 0 && (
          <li className="item">
            <span className="att-n">{a.toIssue}</span>
            <div className="item-main">
              <span>{t('mg.att.toIssue', { count: a.toIssue })}</span>
            </div>
            <button type="button" className="btn sm" onClick={() => go('warehouse', 'tab=issue')}>
              {t('mg.att.openIssue')}
            </button>
          </li>
        )}
        {a.returned.map((r) => row(r.id, t('mg.att.returned', { number: r.number, kind: t(`mg.wb.kind.${r.kind}`) }), [r.clientName, r.note].filter(Boolean).join(' · ')))}
        {a.blocked.map((r) => row(r.id, t('mg.att.blocked', { number: r.number, orders: r.orders.map((o) => `${o.orderNumber} — ${fmtSum(o.notPaid)}`).join('; ') }), r.clientName))}
        {a.corrections.map((r) => row(r.waybillId, t('mg.att.correction', { number: r.number }), `${r.clientName} · ${r.reason}`))}
      </ul>
    </section>
  );
}
