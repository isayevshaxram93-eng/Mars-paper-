import type { OrderLineView, OrderView, WaybillCreated } from '@mars/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { Icon } from '../../icons';
import { ErrorNote, Field } from '../../ui';
import { fmtSum, fmtWeight, newKey } from './parts';
import { PrintLinks } from './WaybillCard';

/** Позицию можно выдать: открыта, резка закончена и согласована, не в другой накладной. */
const ready = (o: OrderView, l: OrderLineView) =>
  l.state === 'open' && !o.inWaybill.includes(l.id) && ((l.kind !== 'sheets' && !l.sheetWidthCm) || l.factState === 'ok');
const mixed = (o: OrderView) => o.lines.some((l) => l.batchSheets > 0);

function lineText(l: OrderLineView, t: (k: string, o?: Record<string, unknown>) => string) {
  if (l.kind === 'sheets') return `${l.sheetWidthCm}×${l.sheetLengthCm} · ${t('mg.wb.sheetsN', { n: fmtSum(l.billedSheets ?? l.sheets ?? 0) })} · ${fmtWeight(l.weightKg ?? 0)} ${t('stock.kg')}`;
  return `${l.units.map((u) => u.number).join(', ')} · ${fmtWeight(l.weightKg ?? 0, 1)} ${t('stock.kg')}`;
}

/**
 * Оформление накладной (У9-5, У9-18, У9-21): позиции этого заказа и, по желанию, других готовых
 * заказов того же клиента (№76); водитель — из карточки клиента или новый (№78, R-159).
 */
export function WaybillForm({ order, onClose }: { order: OrderView; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const client = useQuery({ queryKey: ['client', order.clientId], queryFn: ({ signal }) => api.client(order.clientId, signal) });
  const others = useQuery({
    queryKey: ['orders', 'readyFor', order.clientId],
    queryFn: async ({ signal }) => {
      const rows = (await api.orders({ tab: 'ready', clientId: order.clientId }, signal)).filter((r) => r.id !== order.id);
      return Promise.all(rows.map((r) => api.order(r.id, signal)));
    },
  });
  const orders = useMemo(() => [order, ...(others.data ?? []).filter((o) => o.can.waybill)], [order, others.data]);
  const [pick, setPick] = useState<string[]>(() => order.lines.filter((l) => ready(order, l)).map((l) => l.id));
  const drivers = client.data?.drivers ?? [];
  const [driverId, setDriverId] = useState<string>('');
  const [d, setD] = useState({ name: '', phone: '', plate: '' });
  const [note, setNote] = useState('');
  const [key] = useState(newKey);
  const [done, setDone] = useState<WaybillCreated | null>(null);
  const choose = (id: string) => {
    setDriverId(id);
    const x = drivers.find((v) => v.id === id);
    setD(x ? { name: x.fullName, phone: x.phone ?? '', plate: x.vehiclePlate ?? '' } : { name: '', phone: '', plate: '' });
  };
  const toggle = (o: OrderView, l: OrderLineView, on: boolean) => {
    // Смешанный заказ — только целиком (решение 10): отмечаются сразу все его позиции.
    const ids = mixed(o) ? o.lines.filter((x) => ready(o, x)).map((x) => x.id) : [l.id];
    setPick((p) => (on ? [...new Set([...p, ...ids])] : p.filter((x) => !ids.includes(x))));
  };
  const create = useMutation({
    mutationFn: () => api.createWaybill({ lineIds: pick, driver: { driverId: driverId || null, ...d }, note: note.trim() || null, idempotencyKey: key }),
    onSuccess: async (r) => {
      setDone(r);
      await Promise.all(['order', 'orders', 'waybills', 'client', 'waybillAttention'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
    },
  });

  if (done) {
    return (
      <div className="wb-form form">
        <p className="ok-note" role="status">
          <Icon name="check" />
          {t('mg.wb.created', { n: done.number })}
        </p>
        {done.warnings.length > 0 && (
          <p className="err">
            <Icon name="alert" />
            {t('mg.wb.warn', { orders: done.warnings.map((w) => `${w.orderNumber} — ${fmtSum(w.notPaid)}`).join('; ') })}
          </p>
        )}
        <p className="cl">{t('mg.wb.printHint')}</p>
        <PrintLinks path={`/waybills/${done.id}/pdf`} />
        <div className="row-btns">
          <button type="button" className="btn quiet sm" onClick={onClose}>
            {t('mg.wb.done')}
          </button>
        </div>
      </div>
    );
  }

  const valid = pick.length > 0 && d.name.trim().length >= 2 && d.phone.replace(/\D/g, '').length >= 9 && d.plate.trim().length >= 2;
  return (
    <form
      className="wb-form form"
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate();
      }}
    >
      <p className="cl">{t('mg.wb.newLead')}</p>
      <fieldset className="wb-pick">
        <legend className="lbl">{t('mg.wb.pickLines')}</legend>
        {orders.map((o, i) => (
          <div key={o.id} className="wb-order">
            {i === 1 && <p className="hint">{t('mg.wb.otherOrders')}</p>}
            <b className="wb-on">{o.number}</b>
            {mixed(o) && <span className="cl"> · {t('mg.wb.wholeOnly')}</span>}
            {o.lines
              .filter((l) => l.state === 'open')
              .map((l) => {
                const ok = ready(o, l);
                return (
                  <label key={l.id} className="check">
                    <input type="checkbox" disabled={!ok} checked={ok && pick.includes(l.id)} onChange={(e) => toggle(o, l, e.target.checked)} />
                    <span>
                      <b>{l.label}</b> <span className="cl">· {lineText(l, t)}</span>
                      {!ok && <span className="cl"> · {o.inWaybill.includes(l.id) ? t('mg.wb.inOther', { n: o.waybills.find((w) => w.status === 'draft' || w.status === 'returned')?.number ?? '' }) : t('mg.wb.notReady')}</span>}
                    </span>
                  </label>
                );
              })}
          </div>
        ))}
      </fieldset>
      <Field label={t('mg.wb.driverPick')}>
        {(id) => (
          <div className="inp">
            <select id={id} value={driverId} onChange={(e) => choose(e.target.value)}>
              <option value="">{t('mg.wb.driverNew')}</option>
              {drivers.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.fullName}
                  {v.vehiclePlate ? ` · ${v.vehiclePlate}` : ''}
                </option>
              ))}
            </select>
          </div>
        )}
      </Field>
      <div className="grid2">
        <Field label={t('mg.wb.driverName')}>
          {(id) => (
            <div className="inp">
              <input id={id} required maxLength={200} autoComplete="off" value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} />
            </div>
          )}
        </Field>
        <Field label={t('mg.wb.driverPhone')}>
          {(id) => (
            <div className="inp">
              <input id={id} required inputMode="tel" maxLength={30} autoComplete="off" value={d.phone} onChange={(e) => setD({ ...d, phone: e.target.value })} />
            </div>
          )}
        </Field>
        <Field label={t('mg.wb.driverPlate')}>
          {(id) => (
            <div className="inp">
              <input id={id} required maxLength={20} autoComplete="off" value={d.plate} onChange={(e) => setD({ ...d, plate: e.target.value.toUpperCase() })} />
            </div>
          )}
        </Field>
        <Field label={t('mg.wb.note')}>
          {(id) => (
            <div className="inp">
              <input id={id} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
          )}
        </Field>
      </div>
      {!driverId && <p className="hint">{t('mg.wb.driverSaved')}</p>}
      <div className="row-btns">
        <button type="submit" className="btn primary" disabled={!valid || create.isPending}>
          <Icon name="file" />
          {t('mg.wb.create')}
        </button>
        <button type="button" className="btn quiet" onClick={onClose}>
          {t('common.cancel')}
        </button>
      </div>
      <ErrorNote error={create.error} />
    </form>
  );
}
