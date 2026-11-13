import { ORDER_RESERVE_DAYS, type OrderEventView, type OrderLineView, type OrderView } from '@mars/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote } from '../../ui';
import { Sec } from '../clients/Sections';
import { fmtKg } from '../stock/StockTab';
import { Money, OrderFlags, StatusTrack, fmtSum, fmtWeight } from './parts';
import { WaybillBadge, WaybillCard } from './WaybillCard';
import { WaybillForm } from './WaybillForm';
import { InvoiceForm, InvoiceList } from './Invoices';

function useOrderAction<T>(id: string, fn: (v: T) => Promise<unknown>, after?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['order', id] });
      await qc.invalidateQueries({ queryKey: ['orders'] });
      await qc.invalidateQueries({ queryKey: ['ordersAttention'] });
      await qc.invalidateQueries({ queryKey: ['stock'] });
      after?.();
    },
    onError: () => void qc.invalidateQueries({ queryKey: ['order', id] }),
  });
}

/** Поле с причиной и кнопкой подтверждения — вместо отдельного окна (DESIGN.md: опасное действие без окна). */
function ReasonLine({ label, action, danger, pending, onSubmit, onClose }: { label: string; action: string; danger?: boolean; pending: boolean; onSubmit: (r: string) => void; onClose: () => void }) {
  const { t } = useTranslation();
  const [v, setV] = useState('');
  return (
    <div className="confirm-line">
      <div className="inp">
        <input autoFocus maxLength={300} placeholder={label} aria-label={label} value={v} onChange={(e) => setV(e.target.value)} />
      </div>
      <div className="row-btns">
        <button type="button" className={`btn sm${danger ? ' danger' : ''}`} disabled={v.trim().length < 3 || pending} onClick={() => onSubmit(v.trim())}>
          {action}
        </button>
        <button type="button" className="btn quiet sm" onClick={onClose}>
          {t('common.cancel')}
        </button>
      </div>
    </div>
  );
}

/**
 * Факт резчика (Л-5, Л-6, docs/17): вес и количество вводит резчик. Менеджер видит отклонение,
 * подтверждает его после повторной проверки или записывает согласование количества с клиентом.
 */
function FactPanel({ order, line }: { order: OrderView; line: OrderLineView }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<'none' | 'confirm' | 'actual' | 'ordered' | 'recut'>('none');
  const confirm = useOrderAction(order.id, (r: string) => api.confirmWeight(order.id, line.id, r), () => setMode('none'));
  const agree = useOrderAction(order.id, (v: { accept: 'actual' | 'ordered' | 'recut'; note: string }) => api.agreeCount(order.id, line.id, v.accept, v.note), () => setMode('none'));
  const st = line.factState;
  if (!st || st === 'ok') return null;
  // Заказ отменяется (docs/26): количество с клиентом не согласуется; ждём только сдачу листов резчиком.
  const wait = order.cancelling ?? order.closing;
  if (wait && (st === 'none' || st === 'count_agree')) {
    return wait.awaitingFact.includes(line.id) ? <p className="muted small">{t('orders.cancelling.waitFact')}</p> : null;
  }
  if (st === 'none') return <p className="muted small">{t('orders.fact.waiting')}</p>;
  const made = (line.actualSheets ?? 0) + line.batchSheets;
  const ordered = line.sheets ?? 0;
  const can = order.can.resolveFact;
  return (
    <div className="fact-note">
      {(st === 'weight_recheck' || st === 'weight_confirm') && (
        <p className="warn">
          <Icon name="alert" />
          {t(st === 'weight_recheck' ? 'orders.fact.recheck' : 'orders.fact.confirm', {
            kg: fmtKg(line.actualKg ?? '0'),
            billed: fmtWeight(line.measurements.at(-1)?.theoreticalKg ?? line.exactKg ?? line.factBilledKg ?? '0'),
            diff: fmtWeight(line.deviationKg ?? '0').replace('-', '−'),
            pct: (line.deviationPercent ?? '0').replace('-', '−').replace('.', ','),
          })}
        </p>
      )}
      {st === 'count_agree' && (
        <p className="warn">
          <Icon name="alert" />
          {t('orders.fact.count', { made: fmtSum(made), ordered: fmtSum(ordered) })}
        </p>
      )}
      {can && st === 'weight_confirm' && mode === 'none' && (
        <button type="button" className="btn sm" onClick={() => setMode('confirm')}>
          {t('orders.fact.confirmBtn')}
        </button>
      )}
      {can && st === 'count_agree' && mode === 'none' && (
        <div className="row-btns">
          <button type="button" className="btn sm" onClick={() => setMode('actual')}>
            {t('orders.fact.acceptActual', { n: fmtSum(made) })}
          </button>
          {made < ordered && (
            <button type="button" className="btn ghost sm" onClick={() => setMode('recut')}>
              {t('orders.fact.recut', { n: fmtSum(ordered - made) })}
            </button>
          )}
          {made > ordered && (
            <button type="button" className="btn ghost sm" onClick={() => setMode('ordered')}>
              {t('orders.fact.acceptOrdered', { n: fmtSum(ordered), extra: fmtSum(made - ordered) })}
            </button>
          )}
        </div>
      )}
      {mode === 'confirm' && (
        <ReasonLine label={t('orders.fact.reason')} action={t('orders.fact.confirmBtn')} pending={confirm.isPending} onSubmit={(r) => confirm.mutate(r)} onClose={() => setMode('none')} />
      )}
      {(mode === 'actual' || mode === 'ordered' || mode === 'recut') && (
        <ReasonLine
          label={t('orders.fact.agreement')}
          action={t('common.save')}
          pending={agree.isPending}
          onSubmit={(note) => agree.mutate({ accept: mode, note })}
          onClose={() => setMode('none')}
        />
      )}
      <ErrorNote error={confirm.error ?? agree.error} />
    </div>
  );
}

/** История измерений резчика и подтверждений (ВР-10): вес резчика — контроль, сумма клиента не меняется. */
function Measurements({ l }: { l: OrderLineView }) {
  const { t, i18n } = useTranslation();
  return (
    <details className="measures">
      <summary>{t('orders.meas.title', { n: l.measurements.length })}</summary>
      <ul className="cuts">
        {l.measurements.map((m) => (
          <li key={m.id}>
            {m.kind === 'confirm'
              ? t('orders.meas.confirm', { by: m.by ?? '', reason: m.reason ?? '' })
              : t('orders.meas.line', {
                  kind: t(`orders.meas.kinds.${m.kind}`),
                  n: fmtSum(m.sheets ?? 0),
                  kg: fmtKg(m.actualKg ?? '0'),
                  exact: fmtWeight(m.theoreticalKg ?? '0'),
                  diff: fmtWeight(m.diffKg ?? '0').replace('-', '−'),
                  pct: (m.diffPercent ?? '0').replace('-', '−').replace('.', ','),
                  who: m.cutter ?? m.by ?? '',
                })}
            {m.kind !== 'confirm' && m.reason && <span> · {t('orders.meas.reason', { reason: m.reason })}</span>}
            {m.kind !== 'confirm' && m.within === false && <b className="warn-t"> · {t('orders.meas.outside')}</b>}
            {m.units.length > 0 && <span className="cl"> · {m.units.join(', ')}</span>}
            <span className="cl"> · {formatDateTime(m.at, i18n.language)}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function LineRow({ order, l }: { order: OrderView; l: OrderLineView }) {
  const { t, i18n } = useTranslation();
  const unit = l.priceUnit === 'pack' ? t('orders.perPack') : t('orders.perKg');
  const what =
    l.kind === 'sheets'
      ? `${l.sheetWidthCm}×${l.sheetLengthCm} ${t('catalog.cm')} · ${t('orders.sheetsN', { count: l.sheets ?? 0, n: fmtSum(l.sheets ?? 0) })}`
      : l.units.length
        ? l.units.map((u) => `${u.number} (${fmtKg(u.weightKg)})`).join(', ')
        : t('orders.pcsN', { count: l.unitCount ?? 0 });
  return (
    <li className="oitem">
      <div className="oitem-h">
        <div>
          <b>
            {l.label} · {l.format}
          </b>
          <span className="cl">
            {t(`orders.kinds.${l.kind}`)} · {what}
            {l.pick === 'auto' ? ` · ${t('orders.card.autoPick')}` : ''}
            {l.kind === 'rolls' && l.sheetWidthCm ? ` · ${t('orders.card.rollCut', { size: `${l.sheetWidthCm}×${l.sheetLengthCm}` })}` : ''}
            {l.batchSheets > 0 ? ` · ${t('orders.card.fromStock', { n: fmtSum(l.batchSheets), batches: l.batches.map((b) => b.number).join(', ') })}` : ''}
            {l.madeBefore > 0 && l.factState !== 'ok' ? ` · ${t('orders.card.madeBefore', { n: fmtSum(l.madeBefore) })}` : ''}
          </span>
        </div>
        <span className="num">
          <Money value={l.sum} />
        </span>
      </div>
      <dl className="ocalc">
        {l.kind === 'sheets' && (
          <div>
            <dt>{t('orders.card.theoretical')}</dt>
            <dd>
              {fmtWeight(l.exactKg ?? l.theoreticalKg!)} {t('stock.kg')}
            </dd>
          </div>
        )}
        {l.kind === 'sheets' && (
          <div>
            <dt>{order.pricingRule === 'v1' ? t('orders.card.billedOld') : t('orders.card.billed')}</dt>
            <dd>
              {fmtWeight(l.billedKg!)} {t('stock.kg')}
              {l.billedSheets !== l.sheets && <span className="cl"> {t('orders.sheetsN', { count: l.billedSheets ?? 0, n: fmtSum(l.billedSheets ?? 0) })}</span>}
            </dd>
          </div>
        )}
        {l.kind === 'sheets' && (
          <div>
            <dt>{t('orders.card.actual')}</dt>
            <dd>{l.actualKg ? `${fmtKg(l.actualKg)} ${t('stock.kg')} · ${t('orders.sheetsN', { count: l.actualSheets ?? 0, n: fmtSum(l.actualSheets ?? 0) })}` : '—'}</dd>
          </div>
        )}
        {l.kind === 'rolls' && (
          <div>
            <dt>{t('orders.card.weight')}</dt>
            <dd>
              {fmtKg(l.weightKg ?? 0)} {t('stock.kg')}
            </dd>
          </div>
        )}
        <div>
          <dt>{l.priceKind === 'cut' ? t('orders.card.priceCut') : t('orders.card.price')}</dt>
          <dd>
            {fmtSum(l.price)} <span className="unit">{unit}</span>
            {l.discount > 0 && <span className="cl"> {t('orders.card.discount', { d: fmtSum(l.discount) })}</span>}
          </dd>
        </div>
        {l.consumedKg && (
          <div>
            <dt>{t('orders.card.consumed')}</dt>
            <dd>
              {fmtKg(l.consumedKg)} {t('stock.kg')}
              {l.controlDiffKg && <span className="cl"> {t('orders.card.controlDiff', { kg: fmtKg(l.controlDiffKg).replace('-', '−') })}</span>}
            </dd>
          </div>
        )}
        {l.state === 'open' && (
          <div>
            <dt>{t('orders.card.reserved')}</dt>
            <dd>
              {fmtKg(l.reservedKg)} {t('stock.kg')}
            </dd>
          </div>
        )}
      </dl>
      {l.state === 'issued' && (
        <span className="badge ok">
          <i aria-hidden="true" />
          {t('orders.card.issuedAt', { date: formatDateTime(l.issuedAt!, i18n.language) })}
        </span>
      )}
      {l.needsApproval && order.approval !== 'none' && (
        <span className="cl">{t('orders.card.belowFloor', { floor: fmtSum(l.floor) })}</span>
      )}
      {l.shortageKg && (
        <p className="err">
          <Icon name="alert" />
          {t('orders.card.shortage', { kg: fmtKg(l.shortageKg) })}
        </p>
      )}
      {l.cuts.length > 0 && (
        <ul className="cuts">
          {l.cuts.map((c, i) => (
            <li key={i}>
              {c.clientRoll
                ? t('orders.card.cutClient', { unit: c.unitNumber, used: fmtKg(c.usedKg!), cutter: c.cutter ?? '', date: formatDateTime(c.returnedAt!, i18n.language) })
                : c.returnedAt
                ? t('orders.card.cutDone', { unit: c.unitNumber, used: fmtKg(c.usedKg!), share: fmtKg(c.shareKg!), cutter: c.cutter ?? '' })
                : t('orders.card.cutOpen', { unit: c.unitNumber, cutter: c.cutter ?? '', date: formatDateTime(c.takenAt!, i18n.language) })}
            </li>
          ))}
        </ul>
      )}
      {(l.kind === 'sheets' || l.sheetWidthCm) && l.state === 'open' && <FactPanel order={order} line={l} />}
      {l.measurements.length > 0 && <Measurements l={l} />}
      {l.weighedAt && (
        <span className="cl">{t('orders.card.weighedBy', { who: l.weighedBy ?? '', date: formatDateTime(l.weighedAt, i18n.language) })}</span>
      )}
    </li>
  );
}

/**
 * Деньги заказа (Ф8-1, Ф8-2): сумма, оплачено, осталось, долг и разрешена ли выдача.
 * «В долг» — менеджер; решение сверх лимита — главный менеджер со сроком в днях.
 */
function OrderMoneyBlock({ o }: { o: OrderView }) {
  const { t, i18n } = useTranslation();
  const m = o.money;
  const [days, setDays] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const credit = useOrderAction(o.id, () => api.requestCredit(o.id));
  const decide = useOrderAction(o.id, (v: { approve: boolean; note: string | null }) => api.decideCredit(o.id, v.approve, v.approve ? Number(days || 0) : null, v.note), () => setRejecting(false));
  // Отменяется (docs/26): выдачи не будет — без «выдача запрещена»; оплата вернётся на счёт клиента при завершении.
  const off = o.status === 'cancelled' || o.status === 'cancelling';
  if (off && m.paid === 0) return null;
  const done = o.status === 'issued' || o.status === 'closed' || o.status === 'closing' || off;
  return (
    <Sec title={t('fin.orderTitle')}>
      <div className="money-tiles small">
        <div className="tile">
          <span className="lbl">{t('fin.paid')}</span>
          <Money value={m.paid} />
        </div>
        <div className={m.left > 0 ? 'tile warn' : 'tile good'}>
          <span className="lbl">{t('fin.left')}</span>
          <Money value={m.left} />
        </div>
        {m.debt > 0 && (
          <div className="tile bad">
            <span className="lbl">{t('fin.debt')}</span>
            <Money value={m.debt} />
          </div>
        )}
      </div>
      <p className={done ? 'cl' : m.issueAllowed ? 'ok-note' : 'warn'}>
        {!done && <Icon name={m.issueAllowed ? 'check' : 'alert'} />}
        {done ? t(`fin.payState.${m.payState}`) : m.issueAllowed ? t('fin.issueAllowed') : t('fin.issueBlocked', { sum: fmtSum(m.left) })}
        {m.dueAt && m.debt > 0 && ` · ${t(m.overdue ? 'fin.overdueAt' : 'fin.dueAt', { date: formatDateTime(m.dueAt, i18n.language) })}`}
      </p>
      {o.status === 'cancelling' && <p className="cl">{t('orders.cancelling.money')}</p>}
      {m.credit === 'approved' && <p className="cl">{t('fin.creditApproved', { days: m.creditDays ?? 0 })}</p>}
      {m.credit === 'requested' && <p className="cl">{t('fin.creditRequested')}</p>}
      {m.credit === 'rejected' && <p className="cl">{t('fin.creditRejected')}</p>}
      {o.can.requestCredit && (
        <button type="button" className="btn sm" disabled={credit.isPending} onClick={() => credit.mutate(undefined)}>
          {t('fin.creditBtn')}
        </button>
      )}
      {o.can.decideCredit &&
        (rejecting ? (
          <ReasonLine label={t('orders.card.rejectReason')} action={t('orders.card.reject')} danger pending={decide.isPending} onSubmit={(r) => decide.mutate({ approve: false, note: r })} onClose={() => setRejecting(false)} />
        ) : (
          <div className="row-btns credit-decide">
            <div className="inp short">
              <input inputMode="numeric" aria-label={t('fin.daysLabel')} placeholder={t('fin.daysLabel')} value={days} onChange={(e) => setDays(e.target.value.replace(/\D/g, '').slice(0, 3))} />
              <span className="u">{t('fin.days')}</span>
            </div>
            <button type="button" className="btn sm" disabled={decide.isPending || !days || Number(days) > 365} onClick={() => decide.mutate({ approve: true, note: null })}>
              <Icon name="check" />
              {t('fin.creditApprove')}
            </button>
            <button type="button" className="btn sm danger" onClick={() => setRejecting(true)}>
              {t('orders.card.reject')}
            </button>
          </div>
        ))}
      <ErrorNote error={credit.error ?? decide.error} />
    </Sec>
  );
}

/** Счета заказа (У9-24) — раздел появляется, когда счёт выставлен. */
function OrderInvoices({ orderId }: { orderId: string }) {
  const { t } = useTranslation();
  const q = useQuery({ queryKey: ['invoices', orderId, ''], queryFn: ({ signal }) => api.invoices({ orderId }, signal) });
  if (!q.data?.length) return null;
  return (
    <Sec title={t('mg.inv.list')}>
      <InvoiceList orderId={orderId} />
    </Sec>
  );
}

/** История заказа словами (№84, У-3): кто, когда, что изменил. */
function eventText(e: OrderEventView, t: (k: string, o?: Record<string, unknown>) => string): string {
  const d = e.data as Record<string, unknown>;
  const s = (v: unknown) => fmtSum(Number(v ?? 0));
  switch (e.type) {
    case 'created':
      return t('orders.ev.created', { total: s(d.total) });
    case 'updated':
      return t('orders.ev.updated', { before: s(d.totalBefore), total: s(d.total) });
    case 'weighed':
      return t('orders.ev.weighed', { kg: fmtKg(String(d.actual)), before: s(d.totalBefore), total: s(d.total) });
    case 'fact':
      // Нет пригодных листов (отмена или «Закрыть по факту», docs/26, docs/27): причина вместо «разрезан: 0 л.».
      if (Number(d.sheets) === 0 && d.reason) return t('orders.ev.factNone', { reason: d.reason });
      if (d.roll) return t('orders.ev.factRoll', { kg: fmtKg(String(d.kg)), n: fmtSum(Number(d.sheets)) });
      return t(d.recheck ? 'orders.ev.factRecheck' : 'orders.ev.fact', { kg: fmtKg(String(d.kg)), n: fmtSum(Number(d.sheets)), diff: fmtWeight(String(d.diffKg)).replace('-', '−'), before: s(d.totalBefore), total: s(d.total) });
    case 'weight_confirmed':
      return t('orders.ev.weightConfirmed', { reason: d.reason });
    case 'count_agreed':
      if (d.accept === 'recut') return t('orders.ev.countRecut', { n: fmtSum(Number(d.missing)), note: d.note });
      return d.accept === 'actual'
        ? t('orders.ev.countActual', { n: fmtSum(Number(d.billed)), note: d.note, total: s(d.total) })
        : t('orders.ev.countOrdered', { n: fmtSum(Number(d.billed)), extra: fmtSum(Number(d.surplus)), batch: d.batch, note: d.note, total: s(d.total) });
    case 'paid':
      return t('orders.ev.paid', { sum: s(d.amount), reason: d.reason });
    case 'money_returned':
      return t('orders.ev.moneyReturned', { sum: s(d.amount), reason: d.reason });
    case 'credit':
      return d.credit === 'approved' ? t('orders.ev.creditAuto', { days: d.days }) : t('orders.ev.creditRequested', { used: s(d.used), limit: s(d.limit) });
    case 'credit_decided':
      return d.approve ? t('orders.ev.creditApproved', { days: d.days }) : t('orders.ev.creditRejected', { note: d.note ?? '' });
    case 'repriced':
      if (d.rule === 'v2') return t('orders.ev.repricedV2', { before: s(d.totalBefore), total: s(d.total), diff: fmtSum(Number(d.diff ?? 0)).replace('-', '−') });
      return t('orders.ev.repriced', { before: s(d.totalBefore), total: s(d.total) });
    case 'pricing_reviewed':
      return t('orders.ev.pricingReviewed', { note: d.note });
    case 'cut_taken':
      return t('orders.ev.cutTaken', { unit: d.unit, kg: fmtKg(String(d.kg)) });
    case 'cut_returned':
      return t('orders.ev.cutReturned', { unit: d.unit, before: fmtKg(String(d.before)), remainder: fmtKg(String(d.remainder)), used: fmtKg(String(d.used)), share: fmtKg(String(d.share)) });
    case 'approval_decided':
      return d.approve ? t('orders.ev.approved', { note: d.note ?? '' }) : t('orders.ev.rejected', { note: d.note ?? '' });
    case 'change_requested':
      return t('orders.ev.changeRequested', { reason: d.reason });
    case 'change_decided':
      return t(`orders.ev.change_${String(d.decision)}`);
    case 'unit_swapped':
      return t('orders.ev.swapped', { from: d.from, to: d.to, before: s(d.sumBefore), sum: s(d.sum) });
    case 'issued':
      if (d.waybill) return t(d.complete ? 'mg.ev.issued_wb' : 'mg.ev.issued_wb_part', { n: d.waybill });
      return d.complete ? t('orders.ev.issuedAll') : t('orders.ev.issuedPart');
    case 'waybill_created':
      return t('mg.ev.waybill_created', { n: d.waybill });
    case 'waybill_returned':
      return t('mg.ev.waybill_returned', { n: d.waybill, kind: t(`mg.wb.kind.${String(d.kind)}`) + (d.note ? ` — ${String(d.note)}` : '') });
    case 'waybill_cancelled':
      return t('mg.ev.waybill_cancelled', { n: d.waybill, reason: d.reason });
    case 'closed':
      return d.byFact ? t('mg.ev.closed_fact', { reason: d.reason, before: s(d.totalBefore), total: s(d.total) }) : t('mg.ev.closed');
    case 'close_requested':
      return t('mg.ev.close_requested', { reason: d.reason });
    case 'invoice_created':
      return t('mg.ev.invoice_created', { n: d.invoice });
    case 'payment_cancel_debt':
      return t('mg.ev.payment_cancel_debt', { payment: d.payment, sum: s(d.amount) });
    case 'close_decided':
      return t(d.approve ? 'mg.ev.close_approved' : 'mg.ev.close_rejected');
    case 'cancelled':
      return Array.isArray(d.stocked) && d.stocked.length
        ? t('orders.ev.cancelledStocked', { reason: d.reason, batches: (d.stocked as string[]).join(', ') })
        : t('orders.ev.cancelled', { reason: d.reason });
    case 'cancel_started':
      return t('orders.ev.cancelStarted', { reason: d.reason });
    case 'close_started':
      return t('orders.ev.closeStarted', { reason: d.reason });
    case 'rolls_reported':
      return t('orders.ev.rollsReported', {
        units: (d.units as Array<{ unit: string; untouched: boolean; remainder: string; used: string }>)
          .map((u) => (u.untouched ? t('orders.ev.rollUntouched', { unit: u.unit }) : t('orders.ev.rollRemainder', { unit: u.unit, rem: fmtKg(u.remainder), used: fmtKg(u.used) })))
          .join('; '),
        used: fmtKg(String(d.usedKg)),
      }) + (d.reason ? '. ' + t('orders.ev.rollsWaste', { reason: d.reason }) : '');
    case 'extended':
    case 'from_workshop':
    case 'to_workshop':
      return t(`orders.ev.${e.type}`);
    default:
      return e.type;
  }
}

/**
 * Ожидание резчика при отмене (docs/26) или «Закрыть по факту» (docs/27): кто и когда начал, причина, чего ждём,
 * кнопка завершения для ГМ и владельца.
 */
function CutterWaitBlock({
  kind,
  wait,
  reason,
  canFinish,
  pending,
  onFinish,
}: {
  kind: 'cancelling' | 'closing';
  wait: NonNullable<OrderView['cancelling']>;
  reason: string;
  canFinish: boolean;
  pending: boolean;
  onFinish: () => void;
}) {
  const { t, i18n } = useTranslation();
  return (
    <Sec title={t(`orders.${kind}.title`)}>
      <p>{t(`orders.${kind}.line`, { who: wait.by ?? '—', at: formatDateTime(wait.at, i18n.language), reason })}</p>
      {wait.ready ? (
        <p className="ok-note">
          <Icon name="check" />
          {t(`orders.${kind}.ready`)}
        </p>
      ) : (
        <ul className="cl cancel-wait">
          {wait.awaitingFact.length > 0 && <li>{t('orders.cancelling.waitFacts', { n: wait.awaitingFact.length })}</li>}
          {wait.openRolls.length > 0 && <li>{t('orders.cancelling.waitRolls', { rolls: wait.openRolls.join(', ') })}</li>}
          {wait.awaitingRolls.length > 0 && <li>{t('orders.cancelling.waitClientRolls', { n: wait.awaitingRolls.length })}</li>}
        </ul>
      )}
      {wait.reports.map((r) => {
        const wasted = r.sheets === 0 && Number(r.usedKg) > 0;
        return (
          <div key={r.lineId} className={wasted ? 'note warn-note' : 'note info'}>
            <Icon name={wasted ? 'alert' : 'info'} />
            <div>
              <p>{t('orders.cancelling.report', { n: fmtSum(r.sheets), kg: fmtKg(r.kg), used: fmtKg(r.usedKg), who: r.by ?? '', at: formatDateTime(r.at, i18n.language) })}</p>
              <ul className="cl cancel-wait">
                {r.units.map((u) => (
                  <li key={u.unit}>{u.untouched ? t('orders.ev.rollUntouched', { unit: u.unit }) : t('orders.ev.rollRemainder', { unit: u.unit, rem: fmtKg(u.remainder), used: fmtKg(u.used) })}</li>
                ))}
              </ul>
              {r.factReason && <p className="cl">{t('orders.cancelling.factReason', { reason: r.factReason })}</p>}
              {r.reason && <p className="cl">{t('orders.cancelling.wasteReason', { reason: r.reason })}</p>}
            </div>
          </div>
        );
      })}
      <p className="muted small">{t(`orders.${kind}.lead`)}</p>
      {canFinish && (
        <div className="row-btns">
          <button type="button" className="btn danger" disabled={pending} onClick={onFinish}>
            {t(`orders.${kind}.finish`)}
          </button>
        </div>
      )}
    </Sec>
  );
}

/**
 * Карточка заказа: паспорт (номер, клиент, итог), дорожка статуса, позиции с весом и резервом,
 * согласования, история. Кнопки — только те, что разрешены этому сотруднику (раздел 8 ТЗ).
 */
export function OrderCard({ id, onBack, onEdit, onRepeat }: { id: string; onBack: () => void; onEdit: (o: OrderView) => void; onRepeat: (o: OrderView) => void }) {
  const { t, i18n } = useTranslation();
  const q = useQuery({ queryKey: ['order', id], queryFn: ({ signal }) => api.order(id, signal), refetchInterval: 30_000 });
  const [mode, setMode] = useState<'none' | 'cancel' | 'change' | 'reject' | 'approve' | 'close' | 'pricing'>('none');
  const [wbForm, setWbForm] = useState(false);
  const [invForm, setInvForm] = useState(false);
  const [wbOpen, setWbOpen] = useState<string | null>(null);
  const [closeNote, setCloseNote] = useState<string | null>(null);
  const close = () => setMode('none');
  const toWorkshop = useOrderAction(id, () => api.toWorkshop(id));
  const fromWorkshop = useOrderAction(id, () => api.fromWorkshop(id));
  const cancel = useOrderAction(id, (r: string) => api.cancelOrder(id, r), close);
  const finishCancel = useOrderAction(id, () => api.finishCancel(id));
  const finishClose = useOrderAction(id, () => api.finishClose(id));
  const change = useOrderAction(id, (r: string) => api.requestChange(id, r), close);
  const decide = useOrderAction(id, (v: { approve: boolean; note: string | null }) => api.decidePrice(id, v.approve, v.note), close);
  const decideChange = useOrderAction(id, (v: 'return' | 'cancel' | 'reject') => api.decideChange(id, v, null));
  const extend = useOrderAction(id, (d: number) => api.extendOrder(id, d));
  const closeByFact = useOrderAction(
    id,
    async (r: string) => {
      const res = await api.closeOrder(id, r);
      setCloseNote(res.state === 'closed' ? null : res.state);
    },
    close,
  );
  const decideClose = useOrderAction(id, (approve: boolean) => api.decideClose(id, approve, null));
  const reviewPricing = useOrderAction(id, (r: string) => api.reviewPricing(id, r), () => setMode('none'));
  const o = q.data;
  if (!o) {
    return (
      <section className="panel">
        <div className="pb">{q.isError ? <ErrorNote error={q.error} /> : <p className="muted">{t('common.loading')}</p>}</div>
      </section>
    );
  }
  const err = toWorkshop.error ?? fromWorkshop.error ?? cancel.error ?? finishCancel.error ?? finishClose.error ?? change.error ?? decide.error ?? decideChange.error ?? extend.error ?? closeByFact.error ?? decideClose.error;
  const shortage = o.lines.some((l) => l.shortageKg);
  return (
    <section className="panel ocard" aria-labelledby="oc-title">
      <div className="pass opass">
        <button type="button" className="btn quiet sm back" onClick={onBack}>
          <Icon name="back" />
          {t('orders.back')}
        </button>
        <div className="opass-top">
          <div>
            <h2 id="oc-title">{o.number}</h2>
            <div className="cl">
              {o.clientName} · {t('orders.card.manager', { name: o.managerName ?? '—' })} · {formatDateTime(o.createdAt, i18n.language)}
            </div>
          </div>
          <div className="key">
            <div className="cl">{o.lines.some((l) => l.kind === 'sheets' && !l.actualKg) ? t('orders.card.totalPreliminary') : t('orders.card.total')}</div>
            <div className="vl">
              {fmtSum(o.total)}
              <span className="unit">{t('orders.sum')}</span>
            </div>
          </div>
        </div>
        <div className="pass-line">
          <StatusTrack status={o.status} />
          <OrderFlags urgent={o.urgent} approval={o.approval} expired={o.reserveExpired} shortage={shortage} />
        </div>
        <div className="row-btns">
          {o.can.waybill && !wbForm && (
            <button type="button" className="btn primary" onClick={() => setWbForm(true)}>
              <Icon name="file" />
              {t('mg.wb.new')}
            </button>
          )}
          {o.can.invoice && !invForm && (
            <button type="button" className="btn" onClick={() => setInvForm(true)}>
              <Icon name="file" />
              {t('mg.inv.new')}
            </button>
          )}
          {o.can.toWorkshop && (
            <button type="button" className="btn" disabled={toWorkshop.isPending} onClick={() => toWorkshop.mutate(undefined)}>
              <Icon name="roll" />
              {t('orders.card.toWorkshop')}
            </button>
          )}
          {o.can.edit && (
            <button type="button" className="btn" onClick={() => onEdit(o)}>
              <Icon name="edit" />
              {t('orders.card.edit')}
            </button>
          )}
          {o.can.returnFromWorkshop && (
            <button type="button" className="btn" disabled={fromWorkshop.isPending} onClick={() => fromWorkshop.mutate(undefined)}>
              <Icon name="back" />
              {t('orders.card.fromWorkshop')}
            </button>
          )}
          {o.can.requestChange && mode === 'none' && (
            <button type="button" className="btn" onClick={() => setMode('change')}>
              <Icon name="edit" />
              {t('orders.card.requestChange')}
            </button>
          )}
          <button type="button" className="btn" onClick={() => onRepeat(o)}>
            <Icon name="repeat" />
            {t('orders.card.repeat')}
          </button>
          {o.can.closeByFact && mode === 'none' && (
            <button type="button" className="btn" onClick={() => setMode('close')}>
              {t('mg.close.action')}
            </button>
          )}
          {o.can.cancel && mode === 'none' && (
            <button type="button" className="btn danger" onClick={() => setMode('cancel')}>
              {t('orders.card.cancel')}
            </button>
          )}
        </div>
        {mode === 'cancel' && (
          <>
            {o.lines.some((l) => l.cuts.length > 0 || l.actualKg !== null) && <p className="cl">{t('orders.cancelling.hint')}</p>}
            <ReasonLine label={t('orders.card.cancelReason')} action={t('orders.card.cancel')} danger pending={cancel.isPending} onSubmit={(r) => cancel.mutate(r)} onClose={close} />
          </>
        )}
        {mode === 'close' && (
          <>
            <p className="cl">{t('mg.close.lead')}</p>
            {o.can.closeNeedsApproval && (
              <p className="note info">
                <Icon name="info" />
                <span>{t('mg.close.needsGm')}</span>
              </p>
            )}
            <ReasonLine label={t('mg.close.reason')} action={o.can.closeNeedsApproval ? t('mg.close.request') : t('mg.close.send')} pending={closeByFact.isPending} onSubmit={(r) => closeByFact.mutate(r)} onClose={close} />
          </>
        )}
        {(closeNote === 'requested' || closeNote === 'closing') && (
          <p className="ok-note" role="status">
            <Icon name="check" />
            {t(closeNote === 'requested' ? 'mg.close.requested' : 'orders.closing.started')}
          </p>
        )}
        {mode === 'change' && (
          <ReasonLine label={t('orders.card.changeReason')} action={t('orders.card.send')} pending={change.isPending} onSubmit={(r) => change.mutate(r)} onClose={close} />
        )}
        {o.pricingRule === 'v1' && (
          <div className="note info legacy-note">
            <Icon name="info" />
            <div>
              <p>{t('orders.legacy.lead')}</p>
              {o.pricingReviewed ? (
                <p className="cl">{t('orders.legacy.reviewed', { who: o.pricingReviewed.by ?? '', date: formatDateTime(o.pricingReviewed.at, i18n.language), note: o.pricingReviewed.note ?? '' })}</p>
              ) : (
                o.can.reviewPricing &&
                mode !== 'pricing' && (
                  <button type="button" className="btn sm" onClick={() => setMode('pricing')}>
                    {t('orders.legacy.review')}
                  </button>
                )
              )}
            </div>
          </div>
        )}
        {mode === 'pricing' && (
          <ReasonLine label={t('orders.legacy.note')} action={t('orders.legacy.review')} pending={reviewPricing.isPending} onSubmit={(r) => reviewPricing.mutate(r)} onClose={close} />
        )}
        <ErrorNote error={err ?? reviewPricing.error} />
        {o.status === 'cancelled' && o.cancelReason && <p className="cl">{t('orders.card.cancelledWhy', { reason: o.cancelReason })}</p>}
        {o.status === 'closed' && o.closedAt && (
          <p className="cl">{o.closeReason ? t('mg.close.closedWhy', { reason: o.closeReason }) : t('mg.close.closedAt', { at: formatDateTime(o.closedAt, i18n.language) })}</p>
        )}
      </div>

      {wbForm && (
        <Sec title={t('mg.wb.new')}>
          <WaybillForm order={o} onClose={() => setWbForm(false)} />
        </Sec>
      )}

      {invForm && (
        <Sec title={t('mg.inv.new')}>
          <InvoiceForm order={o} onClose={() => setInvForm(false)} />
        </Sec>
      )}

      {(o.cancelling ?? o.closing) && (
        <CutterWaitBlock
          kind={o.cancelling ? 'cancelling' : 'closing'}
          wait={(o.cancelling ?? o.closing)!}
          reason={(o.cancelling ? o.cancelReason : o.closeReason) ?? ''}
          canFinish={o.cancelling ? o.can.finishCancel : o.can.finishClose}
          pending={finishCancel.isPending || finishClose.isPending}
          onFinish={() => (o.cancelling ? finishCancel.mutate(undefined) : finishClose.mutate(undefined))}
        />
      )}

      <OrderMoneyBlock o={o} />

      <OrderInvoices orderId={o.id} />

      {o.closeRequest && (
        <Sec title={t('mg.close.title')}>
          <p>{t('mg.close.line', { who: o.closeRequest.by ?? '', reason: o.closeRequest.reason })}</p>
          {o.can.decideClose ? (
            <div className="row-btns">
              <button type="button" className="btn" disabled={decideClose.isPending} onClick={() => decideClose.mutate(true)}>
                <Icon name="check" />
                {t('mg.close.approve')}
              </button>
              <button type="button" className="btn quiet" disabled={decideClose.isPending} onClick={() => decideClose.mutate(false)}>
                {t('mg.close.reject')}
              </button>
            </div>
          ) : (
            <p className="cl">{t('orders.card.waitApproval')}</p>
          )}
        </Sec>
      )}

      {o.waybills.length > 0 && (
        <Sec title={t('mg.wb.list')}>
          <ul className="items">
            {o.waybills.map((w) => (
              <li key={w.id} className="item wrap">
                <button type="button" className="item-main rowlink-block" aria-expanded={wbOpen === w.id} onClick={() => setWbOpen(wbOpen === w.id ? null : w.id)}>
                  <b>{w.number}</b>
                  <span className="cl">{formatDateTime(w.issuedAt ?? w.createdAt, i18n.language)}</span>
                </button>
                <WaybillBadge status={w.status} />
                {wbOpen === w.id && (
                  <div className="item-full">
                    <WaybillCard id={w.id} compact />
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Sec>
      )}

      {o.approval === 'pending' && (
        <Sec title={t('orders.card.approvalTitle')}>
          <p className="muted small">{t('orders.card.approvalLead')}</p>
          {o.can.decide ? (
            mode === 'reject' ? (
              <ReasonLine label={t('orders.card.rejectReason')} action={t('orders.card.reject')} danger pending={decide.isPending} onSubmit={(r) => decide.mutate({ approve: false, note: r })} onClose={close} />
            ) : (
              <div className="row-btns">
                <button type="button" className="btn" disabled={decide.isPending} onClick={() => decide.mutate({ approve: true, note: null })}>
                  <Icon name="check" />
                  {t('orders.card.approve')}
                </button>
                <button type="button" className="btn danger" onClick={() => setMode('reject')}>
                  {t('orders.card.reject')}
                </button>
              </div>
            )
          ) : (
            <p className="cl">{t('orders.card.waitApproval')}</p>
          )}
        </Sec>
      )}
      {o.approval === 'rejected' && (
        <Sec title={t('orders.card.rejectedTitle')}>
          <p className="err">
            <Icon name="alert" />
            {t('orders.card.rejectedLead', { note: o.approvalNote ?? '—' })}
          </p>
        </Sec>
      )}
      {o.changeRequest && (
        <Sec title={t('orders.card.changeTitle')}>
          <p>{t('orders.card.changeLine', { who: o.changeRequest.by ?? '', reason: o.changeRequest.reason })}</p>
          {o.can.decide ? (
            <div className="row-btns">
              {o.can.returnFromWorkshop && (
                <button type="button" className="btn" disabled={decideChange.isPending} onClick={() => decideChange.mutate('return')}>
                  {t('orders.card.decideReturn')}
                </button>
              )}
              <button type="button" className="btn danger" disabled={decideChange.isPending} onClick={() => decideChange.mutate('cancel')}>
                {t('orders.card.decideCancel')}
              </button>
              <button type="button" className="btn quiet" disabled={decideChange.isPending} onClick={() => decideChange.mutate('reject')}>
                {t('orders.card.decideReject')}
              </button>
            </div>
          ) : (
            <p className="cl">{t('orders.card.waitApproval')}</p>
          )}
          {o.can.decide && !o.can.returnFromWorkshop && <p className="muted small">{t('orders.card.cutStarted')}</p>}
        </Sec>
      )}

      <Sec title={t('orders.card.lines')}>
        <ul className="olines">
          {o.lines.map((l) => (
            <LineRow key={l.id} order={o} l={l} />
          ))}
        </ul>
      </Sec>

      <Sec title={t('orders.card.reserveTitle')}>
        {o.status === 'cancelled' || o.status === 'issued' || o.status === 'closed' ? (
          <p className="cl">{t('orders.card.noReserve')}</p>
        ) : o.status === 'cancelling' || o.status === 'closing' ? (
          <p className="cl">{t('orders.cancelling.reserve')}</p>
        ) : o.reserveUntil ? (
          <p className={o.reserveExpired ? 'err' : 'cl'}>
            {o.reserveExpired && <Icon name="clock" />}
            {o.reserveExpired ? t('orders.reserve.expired', { date: formatDateTime(o.reserveUntil, i18n.language) }) : t('orders.reserve.until', { date: formatDateTime(o.reserveUntil, i18n.language) })}
          </p>
        ) : (
          <p className="cl">{t('orders.reserve.noTerm')}</p>
        )}
        {o.can.extend && (
          <div className="row-btns">
            <span className="cl ext-label">{t('warehouse.issue.extendLabel')}</span>
            {ORDER_RESERVE_DAYS.map((d) => (
              <button key={d} type="button" className="btn quiet sm" disabled={extend.isPending} onClick={() => extend.mutate(d)}>
                {t('orders.days', { count: d })}
              </button>
            ))}
            <span className="cl">{t('orders.reserve.fromNow')}</span>
          </div>
        )}
        {o.note && <p className="cl">{t('orders.card.note', { note: o.note })}</p>}
      </Sec>

      <Sec title={t('orders.card.history')}>
        <ul className="items">
          {o.events.map((e) => (
            <li key={e.id} className="item">
              <div className="item-main">
                <span>{eventText(e, t)}</span>
                <span className="cl">{[formatDateTime(e.at, i18n.language), e.by].filter(Boolean).join(' · ')}</span>
              </div>
            </li>
          ))}
        </ul>
      </Sec>
    </section>
  );
}
