import { MAX_PAYMENT, hasPermission, type ClientFinance, type Me, type PaymentMethod, type PaymentResult, type RefundView } from '@mars/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote } from '../../ui';
import { Money, fmtSum, newKey } from '../orders/parts';
import { InvoiceList } from '../orders/Invoices';

/** Сумма в сумах: только цифры, пробелы между разрядами допустимы. */
export function parseSum(v: string): number | null {
  const s = v.replace(/[\s ]/g, '');
  if (!/^\d{1,11}$/.test(s)) return null;
  const n = Number(s);
  return n > 0 && n <= MAX_PAYMENT ? n : null;
}

function useMoneyAction<T>(clientId: string, fn: (v: T) => Promise<unknown>, after?: (r: unknown) => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: ['finance'] });
      await qc.invalidateQueries({ queryKey: ['order'] });
      await qc.invalidateQueries({ queryKey: ['orders'] });
      after?.(r);
    },
    onError: () => void qc.invalidateQueries({ queryKey: ['finance', 'client', clientId] }),
  });
}

/** Поле суммы с подписью «сум». */
function SumInput({ id, value, onChange, label }: { id: string; value: string; onChange: (v: string) => void; label: string }) {
  const { t } = useTranslation();
  return (
    <div className="fld">
      <label htmlFor={id}>{label}</label>
      <div className="inp">
        <input id={id} inputMode="numeric" autoComplete="off" value={value} onChange={(e) => onChange(e.target.value)} />
        <span className="u">{t('orders.sum')}</span>
      </div>
    </div>
  );
}

/** Приём оплаты (№18, №19, Ф8-6): деньги сами зачитываются в самые старые заказы (Ф8-9). */
function ReceiveForm({ f }: { f: ClientFinance }) {
  const { t } = useTranslation();
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState<PaymentMethod>(f.can.receive[0]!);
  const [note, setNote] = useState('');
  const [key, setKey] = useState(newKey);
  const [done, setDone] = useState<PaymentResult | null>(null);
  const sum = parseSum(amount);
  const save = useMoneyAction(f.clientId, () => api.receivePayment({ clientId: f.clientId, amount: sum!, method, note: note.trim() || null, idempotencyKey: key }), (r) => {
    setDone(r as PaymentResult);
    setAmount('');
    setNote('');
    setKey(newKey());
  });
  return (
    <form
      className="pay-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (sum) save.mutate(undefined);
      }}
      noValidate
    >
      <h3 className="list-h">{t('fin.receive')}</h3>
      <div className="filters" role="radiogroup" aria-label={t('fin.method')}>
        {f.can.receive.map((m) => (
          <button key={m} type="button" role="radio" className="chip" aria-checked={method === m} aria-pressed={method === m} onClick={() => setMethod(m)}>
            {t(`fin.methods.${m}`)}
          </button>
        ))}
      </div>
      <div className="grid2">
        <SumInput id="pay-sum" label={t('fin.amount')} value={amount} onChange={(v) => { setAmount(v); setDone(null); }} />
        <div className="fld">
          <label htmlFor="pay-note">{t('fin.note')}</label>
          <div className="inp">
            <input id="pay-note" maxLength={300} autoComplete="off" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        </div>
      </div>
      {sum !== null && f.unpaid > 0 && <p className="muted small">{t('fin.willGo', { sum: fmtSum(Math.min(sum, f.unpaid)), advance: fmtSum(Math.max(0, sum - f.unpaid)) })}</p>}
      <ErrorNote error={save.error} />
      {done && (
        <p className="ok-note" role="status">
          <Icon name="check" />
          {t('fin.received', { number: done.number })}{' '}
          {done.applied.map((a) => t('fin.appliedTo', { order: a.orderNumber, sum: fmtSum(a.amount) })).join(', ')}
          {done.advance > 0 && ` · ${t('fin.advanceNow', { sum: fmtSum(done.advance) })}`}
        </p>
      )}
      <div className="row-btns">
        <button type="submit" className="btn primary" disabled={!sum || save.isPending}>
          {t('fin.receiveBtn')}
        </button>
      </div>
    </form>
  );
}

/** Лимит и срок оплаты клиента (Ф8-3, Ф8-4): меняют владелец и главный менеджер. */
function CreditLine({ f }: { f: ClientFinance }) {
  const { t } = useTranslation();
  const [edit, setEdit] = useState(false);
  const [limit, setLimit] = useState(String(f.creditLimit));
  const [days, setDays] = useState(String(f.creditDays));
  const l = limit.trim() === '0' ? 0 : parseSum(limit);
  const d = /^\d{1,3}$/.test(days.trim()) && Number(days) <= 365 ? Number(days) : null;
  const save = useMoneyAction(f.clientId, () => api.setCredit(f.clientId, l!, d!), () => setEdit(false));
  return (
    <div className="credit-line">
      <p>
        {f.creditLimit > 0 ? t('fin.limit', { limit: fmtSum(f.creditLimit), used: fmtSum(f.creditUsed), days: f.creditDays }) : t('fin.noLimit')}
        {f.can.setCredit && !edit && (
          <button type="button" className="btn quiet sm" onClick={() => setEdit(true)}>
            <Icon name="edit" />
            {t('fin.setLimit')}
          </button>
        )}
      </p>
      {edit && (
        <form
          className="grid2"
          onSubmit={(e) => {
            e.preventDefault();
            if (l !== null && d !== null) save.mutate(undefined);
          }}
          noValidate
        >
          <SumInput id="cr-limit" label={t('fin.limitLabel')} value={limit} onChange={setLimit} />
          <div className="fld">
            <label htmlFor="cr-days">{t('fin.daysLabel')}</label>
            <div className="inp">
              <input id="cr-days" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
              <span className="u">{t('fin.days')}</span>
            </div>
          </div>
          <ErrorNote error={save.error} />
          <div className="row-btns">
            <button type="submit" className="btn sm" disabled={l === null || d === null || save.isPending}>
              {t('common.save')}
            </button>
            <button type="button" className="btn quiet sm" onClick={() => setEdit(false)}>
              {t('common.cancel')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

function ReasonInline({ label, action, pending, onSubmit, onClose }: { label: string; action: string; pending: boolean; onSubmit: (r: string) => void; onClose: () => void }) {
  const { t } = useTranslation();
  const [v, setV] = useState('');
  return (
    <div className="confirm-line">
      <div className="inp">
        <input autoFocus maxLength={300} placeholder={label} aria-label={label} value={v} onChange={(e) => setV(e.target.value)} />
      </div>
      <div className="row-btns">
        <button type="button" className="btn sm danger" disabled={v.trim().length < 3 || pending} onClick={() => onSubmit(v.trim())}>
          {action}
        </button>
        <button type="button" className="btn quiet sm" onClick={onClose}>
          {t('common.cancel')}
        </button>
      </div>
    </div>
  );
}

const PAY_RIGHT = { cash: 'payments.cash', bank: 'payments.bank', card: 'payments.card' } as const;

/**
 * Возврат аванса (Р-08; замечание приёмки №1): запрос менеджера или бухгалтера → решение ГМ или владельца
 * (только тогда аванс уменьшается) → выплата кассира или бухгалтера тем способом, что указан в запросе.
 * Ошибочный возврат исправляется обратной операцией с причиной; запись и история остаются.
 */
export function RefundRow({ r, me, clientId }: { r: RefundView; me: Me; clientId: string }) {
  const { t, i18n } = useTranslation();
  const [reversing, setReversing] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  // Причина отказа обязательна (docs/22, п. 6); одобрение — без комментария.
  const decide = useMoneyAction(clientId, (v: { approve: boolean; note: string | null }) => api.decideRefund(r.id, v.approve, v.note), () => setRejecting(false));
  // Запрет самоподтверждения (docs/22, п. 4): автор запроса (ГМ) его не решает — это делает владелец;
  // свой запрос ГМ может только отменить с причиной (docs/23, п. 4). Владелец свой запрос одобряет сам (docs/23, п. 5).
  const own = r.requestedById === me.id;
  const decidesOwn = !own || me.role === 'owner';
  const canCancel = own && me.role === 'chief_manager' && r.status === 'requested';
  const cancel = useMoneyAction(clientId, (reason: string) => api.cancelRefund(r.id, reason), () => setCancelling(false));
  // Выплату по запросу, который сотрудник сам создал и сам одобрил, отмечает другой сотрудник.
  const selfApproved = own && r.decidedById === me.id;
  const pay = useMoneyAction(clientId, (m: PaymentMethod | null) => api.payRefund(r.id, m));
  const reverse = useMoneyAction(clientId, (reason: string) => api.reverseRefund(r.id, reason), () => setReversing(false));
  const at = (d: string | null) => (d ? formatDateTime(d, i18n.language) : '');
  // Старый запрос без способа — выплачивающий выбирает из своих способов; новый — только указанный способ.
  const methods: PaymentMethod[] = (r.method ? [r.method] : (['cash', 'bank', 'card'] as const)).filter((m) => hasPermission(me, PAY_RIGHT[m]));
  const canReverse = hasPermission(me, 'refunds.approve') && (r.status === 'approved' || r.status === 'paid');
  const trail = [
    t('fin.trailRequested', { who: r.requestedBy ?? '—', at: at(r.requestedAt) }),
    r.status !== 'cancelled' && r.decidedAt && t('fin.trailDecided', { who: r.decidedBy ?? '—', at: at(r.decidedAt) }),
    r.status !== 'cancelled' && r.decisionNote && t('fin.trailNote', { note: r.decisionNote }),
    r.paidAt && t('fin.trailPaid', { who: r.paidBy ?? '—', at: at(r.paidAt) }),
  ].filter(Boolean);
  return (
    <li className="item wrap">
      <div className="item-main">
        <b className={r.status === 'reversed' || r.status === 'rejected' || r.status === 'cancelled' ? 'struck' : undefined}>
          {r.number} · <Money value={r.amount} />
          {r.method && ` · ${t(`fin.methods.${r.method}`)}`}
        </b>
        <span className="cl">
          {r.clientName} · {t('fin.reason')}: {r.reason}
        </span>
        <span className="cl">{trail.join(' · ')}</span>
        {r.status === 'reversed' && (
          <span className="cl err-text">
            {t(r.paidAt ? 'fin.trailReversed' : 'fin.trailUnapproved', { who: r.reversedBy ?? '—', at: at(r.reversedAt), reason: r.reverseReason ?? '' })}
          </span>
        )}
        {r.status === 'cancelled' && (
          <span className="cl err-text">{t('fin.trailCancelled', { who: r.decidedBy ?? '—', at: at(r.decidedAt), reason: r.decisionNote ?? '' })}</span>
        )}
      </div>
      <span className={`badge ${r.status === 'paid' ? 'ok' : r.status === 'rejected' || r.status === 'reversed' || r.status === 'cancelled' ? 'bad' : 'warn'}`}>
        <i aria-hidden="true" />
        {r.status === 'reversed' && !r.paidAt ? t('fin.refundStatus.unapproved') : t(`fin.refundStatus.${r.status}`)}
      </span>
      {r.status === 'requested' && hasPermission(me, 'refunds.approve') && !rejecting && !cancelling && (
        <div className="item-full row-btns">
          {decidesOwn ? (
            <>
              <button type="button" className="btn sm" disabled={decide.isPending} onClick={() => decide.mutate({ approve: true, note: null })}>
                <Icon name="check" />
                {t('fin.approve')}
              </button>
              <button type="button" className="btn sm danger" disabled={decide.isPending} onClick={() => setRejecting(true)}>
                {t('fin.reject')}
              </button>
            </>
          ) : (
            <span className="muted small">{t('fin.ownRequest')}</span>
          )}
          {canCancel && (
            <button type="button" className="btn sm quiet" disabled={cancel.isPending} onClick={() => setCancelling(true)}>
              {t('fin.cancelRequest')}
            </button>
          )}
        </div>
      )}
      {cancelling && (
        <div className="item-full">
          <p className="note">{t('fin.cancelHint')}</p>
          <ReasonInline label={t('fin.refundCancelReason')} action={t('fin.cancelRequest')} pending={cancel.isPending} onSubmit={(reason) => cancel.mutate(reason)} onClose={() => setCancelling(false)} />
        </div>
      )}
      {rejecting && (
        <div className="item-full">
          <ReasonInline label={t('fin.rejectReason')} action={t('fin.reject')} pending={decide.isPending} onSubmit={(note) => decide.mutate({ approve: false, note })} onClose={() => setRejecting(false)} />
        </div>
      )}
      {r.status === 'approved' && hasPermission(me, 'refunds.payout') && methods.length > 0 && !selfApproved && (
        <div className="item-full row-btns">
          {methods.map((m) => (
            <button key={m} type="button" className="btn sm" disabled={pay.isPending} onClick={() => pay.mutate(r.method ? null : m)}>
              {t('fin.payMark', { method: t(`fin.methods.${m}`).toLowerCase() })}
            </button>
          ))}
        </div>
      )}
      {canReverse && !reversing && (
        <div className="item-full row-btns">
          <button type="button" className="btn quiet sm" onClick={() => setReversing(true)}>
            {t(r.status === 'approved' ? 'fin.unapprove' : 'fin.reverse')}
          </button>
        </div>
      )}
      {reversing && (
        <div className="item-full">
          <p className="note">{t(r.status === 'approved' ? 'fin.unapproveHint' : 'fin.reverseHint')}</p>
          <ReasonInline label={t('fin.reverseReason')} action={t('fin.reverseBtn')} pending={reverse.isPending} onSubmit={(reason) => reverse.mutate(reason)} onClose={() => setReversing(false)} />
        </div>
      )}
      <div className="item-full">
        <ErrorNote error={decide.error ?? pay.error ?? reverse.error ?? cancel.error} />
      </div>
    </li>
  );
}

function RefundForm({ f, onDone }: { f: ClientFinance; onDone: (number: string) => void }) {
  const { t } = useTranslation();
  // Свободно для нового запроса: аванс минус уже ждущие решения запросы.
  const max = Math.max(0, f.advance - f.refundsPending);
  const [amount, setAmount] = useState(String(max));
  const [method, setMethod] = useState<PaymentMethod | null>(null);
  const [reason, setReason] = useState('');
  const [key] = useState(newKey);
  const sum = parseSum(amount);
  const tooMuch = sum !== null && sum > max;
  const ok = sum !== null && !tooMuch && method !== null && reason.trim().length >= 3;
  const save = useMoneyAction(
    f.clientId,
    () => api.requestRefund({ clientId: f.clientId, amount: sum!, method: method!, reason: reason.trim(), idempotencyKey: key }),
    (r) => onDone((r as { number: string }).number),
  );
  return (
    <form
      className="pay-form refund-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) save.mutate(undefined);
      }}
      noValidate
    >
      <h3 className="list-h">{t('fin.refundRequest')}</h3>
      <div className="filters" role="radiogroup" aria-label={t('fin.refundMethod')}>
        <span className="muted small">{t('fin.refundMethod')}:</span>
        {(['cash', 'bank', 'card'] as const).map((m) => (
          <button key={m} type="button" role="radio" className="chip" aria-checked={method === m} aria-pressed={method === m} onClick={() => setMethod(m)}>
            {t(`fin.methods.${m}`)}
          </button>
        ))}
      </div>
      <div className="grid2">
        <SumInput id="rf-sum" label={t('fin.refundAmount')} value={amount} onChange={setAmount} />
        <div className="fld">
          <label htmlFor="rf-reason">{t('fin.reason')}</label>
          <div className="inp">
            <input id="rf-reason" maxLength={300} autoComplete="off" value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
        </div>
      </div>
      <p className={tooMuch ? 'err-text small' : 'muted small'} role={tooMuch ? 'alert' : undefined}>
        {tooMuch ? t('fin.refundTooMuch', { sum: fmtSum(max) }) : t('fin.refundMax', { sum: fmtSum(max) })}
      </p>
      <ErrorNote error={save.error} />
      <div className="row-btns">
        <button type="submit" className="btn primary sm" disabled={!ok || save.isPending}>
          {t('fin.refundSend')}
        </button>
        <button type="button" className="btn quiet sm" onClick={() => onDone('')}>
          {t('common.cancel')}
        </button>
      </div>
    </form>
  );
}

/** Что изменит отмена оплаты (У9-9): все затронутые заказы и суммы — до подтверждения. */
function CancelPreviewBox({ id }: { id: string }) {
  const { t } = useTranslation();
  const q = useQuery({ queryKey: ['cancelPreview', id], queryFn: ({ signal }) => api.cancelPreview(id, signal), staleTime: 0 });
  if (!q.data) return <ErrorNote error={q.error} />;
  const p = q.data;
  return (
    <div className="note warn-box" role="status">
      <b>{t('mg.cp.title', { number: p.number, sum: fmtSum(p.amount) })}</b>
      {p.orders.length === 0 ? (
        <span>{t('mg.cp.none')}</span>
      ) : (
        <ul className="cp-list">
          {p.orders.map((o) => (
            <li key={o.orderId} className={o.closed ? 'err-text' : undefined}>
              {t('mg.cp.line', { number: o.number, before: fmtSum(o.before), after: fmtSum(o.after) })}
              {o.closed && ` — ${t('mg.cp.closed')}`}
            </li>
          ))}
        </ul>
      )}
      {p.advanceBefore !== p.advanceAfter && <span>{t('mg.cp.advance', { before: fmtSum(p.advanceBefore), after: fmtSum(p.advanceAfter) })}</span>}
      <span className="cl">{t('mg.cp.rule')}</span>
    </div>
  );
}

/**
 * Деньги клиента одним взглядом: сколько должен, сколько оплатил, сколько осталось, есть ли аванс,
 * можно ли выдавать. Ниже — приём оплаты, заказы, история оплат и возвраты.
 */
export function ClientMoney({ me, clientId, openOrder }: { me: Me; clientId: string; openOrder?: (id: string) => void }) {
  const { t, i18n } = useTranslation();
  const q = useQuery({ queryKey: ['finance', 'client', clientId], queryFn: ({ signal }) => api.financeClient(clientId, signal), refetchInterval: 30_000 });
  const [cancelId, setCancelId] = useState<string | null>(null);
  const [refund, setRefund] = useState(false);
  const [refundDone, setRefundDone] = useState<string | null>(null);
  const cancel = useMoneyAction(clientId, (v: { id: string; reason: string }) => api.cancelPayment(v.id, v.reason), () => setCancelId(null));
  if (q.isPending) return <p className="pb muted">{t('common.loading')}</p>;
  if (q.isError) return <div className="pb"><ErrorNote error={q.error} /></div>;
  const f = q.data;
  const canCancel = hasPermission(me, 'payments.cancel');
  return (
    <div className="client-money">
      {/*
        Замечания №5 и №8: сверху — состояние клиента (свободный аванс и подтверждённое к выплате — раздельно),
        ниже — движение денег. Получено − зачтено − ожидает выплаты − выплачено = свободный аванс.
      */}
      <div className="money-tiles">
        <div className={f.debt > 0 ? 'tile bad' : 'tile'}>
          <span className="lbl">{t('fin.debt')}</span>
          <Money value={f.debt} />
          {f.overdueDebt > 0 && <span className="cl">{t('fin.overdue', { sum: fmtSum(f.overdueDebt) })}</span>}
        </div>
        <div className="tile">
          <span className="lbl">{t('fin.unpaid')}</span>
          <Money value={f.unpaid} />
        </div>
        <div className={f.advance > 0 ? 'tile good' : 'tile'}>
          <span className="lbl">{t('fin.advance')}</span>
          <Money value={f.advance} />
        </div>
        <div className={f.refundsToPayTotal > 0 ? 'tile warn' : 'tile'}>
          <span className="lbl">{t('fin.toPayTotal')}</span>
          <Money value={f.refundsToPayTotal} />
        </div>
      </div>
      <div className="money-tiles six">
        <div className="tile">
          <span className="lbl">{t('fin.paidTotal')}</span>
          <Money value={f.paidTotal} />
        </div>
        <div className="tile">
          <span className="lbl">{t('fin.appliedTotal')}</span>
          <Money value={f.appliedTotal} />
        </div>
        <div className="tile">
          <span className="lbl">{t('fin.refundedTotal')}</span>
          <Money value={f.refundedTotal} />
        </div>
      </div>
      <p className="muted small">
        {t('fin.moneyHint', { received: fmtSum(f.paidTotal), applied: fmtSum(f.appliedTotal), toPay: fmtSum(f.refundsToPayTotal), refunded: fmtSum(f.refundedTotal), advance: fmtSum(f.advance) })}
      </p>
      <CreditLine f={f} />
      {f.can.receive.length > 0 && <ReceiveForm key={clientId} f={f} />}

      <h3 className="list-h">{t('fin.orders')}</h3>
      {f.orders.length === 0 && <p className="muted small">{t('fin.noOrders')}</p>}
      {f.orders.length > 0 && (
        <ul className="items money-orders">
          {f.orders.map((o) => {
            const closed = o.status === 'issued' || o.status === 'closed' || o.status === 'cancelled' || o.status === 'cancelling' || o.status === 'closing';
            return (
              <li key={o.id} className="item wrap">
                <div className="item-main">
                  <b>
                    {openOrder ? (
                      <button type="button" className="rowlink" onClick={() => openOrder(o.id)}>
                        {o.number}
                      </button>
                    ) : (
                      o.number
                    )}{' '}
                    <span className={`badge ${o.payState === 'paid' ? 'ok' : o.payState === 'debt' ? 'bad' : 'warn'}`}>
                      <i aria-hidden="true" />
                      {o.status === 'cancelled' || o.status === 'cancelling' ? t(`orders.status.${o.status}`) : t(`fin.payState.${o.payState}`)}
                    </span>
                  </b>
                  <span className="cl">
                    {t('fin.orderLine', { total: fmtSum(o.total), paid: fmtSum(o.paid) })}
                    {!closed && ` · ${o.issueAllowed ? t('fin.issueYes') : t('fin.issueNo')}`}
                  </span>
                  {o.dueAt && o.debt > 0 && (
                    <span className={o.overdue ? 'cl err-text' : 'cl'}>{t(o.overdue ? 'fin.overdueAt' : 'fin.dueAt', { date: formatDateTime(o.dueAt, i18n.language) })}</span>
                  )}
                </div>
                <span className="mv-num money-left">
                  <span className="lbl">{o.debt > 0 ? t('fin.debt') : t('fin.left')}</span>
                  <Money value={o.debt > 0 ? o.debt : o.left} />
                </span>
              </li>
            );
          })}
        </ul>
      )}

      <h3 className="list-h">{t('fin.history')}</h3>
      {f.payments.length === 0 && <p className="muted small">{t('fin.noPayments')}</p>}
      <ul className="items">
        {f.payments.map((p) => (
          <li key={p.id} className="item wrap">
            <div className="item-main">
              <b className={p.status === 'cancelled' ? 'struck' : undefined}>
                {p.number} · <Money value={p.amount} /> · {t(`fin.methods.${p.method}`)}
              </b>
              <span className="cl">
                {[formatDateTime(p.receivedAt, i18n.language), p.receivedBy].filter(Boolean).join(' · ')}
                {p.applied.length > 0 && ` · ${p.applied.map((a) => t('fin.appliedTo', { order: a.orderNumber, sum: fmtSum(a.amount) })).join(', ')}`}
              </span>
              {p.status === 'cancelled' && <span className="cl err-text">{t('fin.cancelled', { reason: p.cancelReason, who: p.cancelledBy ?? '' })}</span>}
            </div>
            {canCancel && p.status === 'posted' && cancelId !== p.id && (
              <button type="button" className="btn quiet sm" onClick={() => setCancelId(p.id)}>
                {t('fin.cancel')}
              </button>
            )}
            {cancelId === p.id && (
              <div className="item-full">
                <CancelPreviewBox id={p.id} />
                <ReasonInline label={t('fin.cancelReason')} action={t('fin.cancel')} pending={cancel.isPending} onSubmit={(reason) => cancel.mutate({ id: p.id, reason })} onClose={() => setCancelId(null)} />
                <ErrorNote error={cancel.error} />
              </div>
            )}
          </li>
        ))}
      </ul>

      <h3 className="list-h">{t('mg.inv.list')}</h3>
      <InvoiceList clientId={clientId} />

      <h3 className="list-h">{t('fin.refunds')}</h3>
      {f.refundsPending > 0 && <p className="muted small">{t('fin.refundsPendingNote', { sum: fmtSum(f.refundsPending) })}</p>}
      {refundDone && (
        <p className="ok-note" role="status">
          <Icon name="check" />
          {/* Замечание №9: сообщение — по роли автора запроса; правила согласования не меняются (docs/22, docs/23). */}
          {t(me.role === 'owner' ? 'fin.refundDoneOwner' : me.role === 'chief_manager' ? 'fin.refundDoneChief' : 'fin.refundDone', { number: refundDone })}
        </p>
      )}
      {f.can.requestRefund && f.advance - f.refundsPending > 0 && !refund && (
        <div className="row-btns">
          <button type="button" className="btn sm" onClick={() => { setRefund(true); setRefundDone(null); }}>
            {t('fin.refundRequest')}
          </button>
        </div>
      )}
      {refund && (
        <RefundForm
          f={f}
          onDone={(number) => {
            setRefund(false);
            setRefundDone(number || null);
          }}
        />
      )}
      {f.refunds.length === 0 && !refund && <p className="muted small">{t('fin.noRefunds')}</p>}
      <ul className="items">
        {f.refunds.map((r) => (
          <RefundRow key={r.id} r={r} me={me} clientId={clientId} />
        ))}
      </ul>
    </div>
  );
}
