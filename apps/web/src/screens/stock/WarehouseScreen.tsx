import { CATEGORIES, hasPermission, parseKg, type CatalogProduct, type Category, type Me, type ReceiptView, type CorrectionKind } from '@mars/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote, Field } from '../../ui';
import { productLabel } from '../catalog/CatalogScreen';
import { fmtKg } from './StockTab';
import { UnitCard } from './UnitCard';
import { IssueOrders } from '../orders/IssueOrders';

export type WarehousePanel =
  | { kind: 'none' }
  | { kind: 'receipt'; id: string }
  | { kind: 'newReceipt' }
  | { kind: 'unit'; id: string };
type Tab = 'receipts' | 'issue' | 'corrections';

/** «A, B и ещё 3» — названия товаров поступления без повторов. */
function shortLabels(labels: string[], t: (k: string, o?: Record<string, unknown>) => string): string {
  const u = [...new Set(labels)];
  return u.length <= 2 ? u.join(', ') : `${u.slice(0, 2).join(', ')} ${t('warehouse.receipt.more', { count: u.length - 2 })}`;
}

const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
const sumKg = (ws: string[]) => ws.reduce((s, w) => s + (parseKg(w) ?? 0), 0) / 10;

// ---------- Новое поступление (главный менеджер, У-1) ----------

interface GroupDraft {
  key: string;
  category: Category;
  productId: string;
  formatId: string;
  cost: string;
  units: Array<{ key: string; weight: string; factory: string }>;
}
const emptyUnit = () => ({ key: newKey(), weight: '', factory: '' });
const emptyGroup = (category: Category = 'roll_paper'): GroupDraft => ({
  key: newKey(),
  category,
  productId: '',
  formatId: '',
  cost: '',
  units: [emptyUnit()],
});

/**
 * Поступление по документам (№9, №23): для группы одинаковых рулонов один раз выбирается товар
 * и формат, затем вводится вес каждого рулона. Себестоимость — за кг в USD (С5-2).
 */
function ReceiptForm({ onDone }: { onDone: (id: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [groups, setGroups] = useState<GroupDraft[]>([emptyGroup()]);
  const [note, setNote] = useState('');
  const [key] = useState(newKey); // одно поступление — один ключ: повторное нажатие не создаёт второе
  const catalogs = useQuery({
    queryKey: ['catalog-all'],
    queryFn: async ({ signal }) => {
      const lists = await Promise.all(CATEGORIES.map((c) => api.catalog(c, false, signal)));
      return lists.flat();
    },
  });
  const products = catalogs.data ?? [];
  const set = (k: string, patch: Partial<GroupDraft>) => setGroups((gs) => gs.map((g) => (g.key === k ? { ...g, ...patch } : g)));
  const setUnit = (gk: string, uk: string, patch: Partial<GroupDraft['units'][number]>) =>
    setGroups((gs) => gs.map((g) => (g.key === gk ? { ...g, units: g.units.map((u) => (u.key === uk ? { ...u, ...patch } : u)) } : g)));

  const save = useMutation({
    mutationFn: () =>
      api.createReceipt({
        note: note.trim() || null,
        idempotencyKey: key,
        groups: groups.map((g) => ({
          productId: g.productId,
          formatId: g.formatId,
          costPerKgUsd: g.cost.trim() || null,
          units: g.units.filter((u) => u.weight.trim()).map((u) => ({ weightKg: u.weight.trim(), factoryNumber: u.factory.trim() || null })),
        })),
      }),
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: ['receipts'] });
      onDone(r.id);
    },
  });
  const allUnits = groups.flatMap((g) => g.units.filter((u) => u.weight.trim()));
  const badWeight = allUnits.some((u) => {
    const v = parseKg(u.weight);
    return v === null || v <= 0;
  });
  const ready = groups.every((g) => g.productId && g.formatId && g.units.some((u) => u.weight.trim())) && !badWeight;
  const dup = save.error instanceof ApiError && save.error.code === 'DUPLICATE' ? save.error.body.fields?.factoryNumbers : null;

  return (
    <section className="panel" aria-labelledby="rf-title">
      <div className="ph">
        <h2 id="rf-title">{t('warehouse.receipt.newTitle')}</h2>
      </div>
      <form
        className="pb form"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          save.mutate();
        }}
        noValidate
      >
        <p className="muted small">{t('warehouse.receipt.newLead')}</p>
        {groups.map((g, gi) => {
          const inCat = products.filter((p) => p.category === g.category);
          const prod = products.find((p) => p.id === g.productId) as CatalogProduct | undefined;
          return (
            <fieldset key={g.key} className="group-box">
              <legend>{t('warehouse.receipt.group', { n: gi + 1 })}</legend>
              <div className="seg-ctl wrap" role="group" aria-label={t('catalog.form.category')}>
                {CATEGORIES.map((c) => (
                  <button key={c} type="button" aria-pressed={g.category === c} onClick={() => set(g.key, { category: c, productId: '', formatId: '' })}>
                    {t(`catalog.categories.${c}`)}
                  </button>
                ))}
              </div>
              <div className="form-1col">
                <Field label={t('warehouse.receipt.product')}>
                  {(id) => (
                    <div className="inp">
                      <select id={id} value={g.productId} onChange={(e) => set(g.key, { productId: e.target.value, formatId: '' })}>
                        <option value="">{t('warehouse.receipt.pickProduct')}</option>
                        {inCat.map((p) => (
                          <option key={p.id} value={p.id}>
                            {productLabel(p, t('catalog.gsm'))}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </Field>
                <Field label={t('warehouse.receipt.format')}>
                  {(id) => (
                    <div className="inp">
                      <select id={id} value={g.formatId} disabled={!prod} onChange={(e) => set(g.key, { formatId: e.target.value })}>
                        <option value="">{t('warehouse.receipt.pickFormat')}</option>
                        {prod?.formats.map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.lengthCm ? `${f.widthCm}×${f.lengthCm} ${t('catalog.cm')}, ${t('catalog.sheetsInPack', { count: f.sheetsPerPack })}` : `${f.widthCm} ${t('catalog.cm')}`}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </Field>
              </div>
              <Field label={<>{t('warehouse.receipt.cost')} <span className="opt">— {t('warehouse.receipt.costHint')}</span></>}>
                {(id) => (
                  <div className="inp narrow">
                    <input id={id} inputMode="decimal" autoComplete="off" value={g.cost} onChange={(e) => set(g.key, { cost: e.target.value })} />
                    <span className="u">$ / {t('stock.kg')}</span>
                  </div>
                )}
              </Field>
              <table className="units-edit">
                <thead>
                  <tr>
                    <th>{g.category === 'china_sheets' ? t('warehouse.receipt.packWeight') : t('warehouse.receipt.rollWeight')}</th>
                    <th>{t('warehouse.receipt.factory')}</th>
                    <th aria-label={t('common.cancel')} />
                  </tr>
                </thead>
                <tbody>
                  {g.units.map((u, ui) => (
                    <tr key={u.key}>
                      <td>
                        <div className="inp">
                          <input
                            inputMode="decimal"
                            autoComplete="off"
                            aria-label={`${t('warehouse.receipt.rollWeight')} ${ui + 1}`}
                            aria-invalid={(u.weight.trim() !== '' && (parseKg(u.weight) ?? 0) <= 0) || undefined}
                            value={u.weight}
                            onChange={(e) => setUnit(g.key, u.key, { weight: e.target.value })}
                            onKeyDown={(e) => {
                              // Enter — следующий рулон: вес вводится подряд, как в документе.
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                if (ui === g.units.length - 1) set(g.key, { units: [...g.units, emptyUnit()] });
                                setTimeout(() => (e.currentTarget.closest('tbody')?.querySelectorAll('input[inputmode=decimal]')[ui + 1] as HTMLInputElement | undefined)?.focus(), 0);
                              }
                            }}
                          />
                          <span className="u">{t('stock.kg')}</span>
                        </div>
                      </td>
                      <td>
                        <div className="inp">
                          <input autoComplete="off" aria-label={`${t('warehouse.receipt.factory')} ${ui + 1}`} value={u.factory} onChange={(e) => setUnit(g.key, u.key, { factory: e.target.value })} />
                        </div>
                      </td>
                      <td>
                        {g.units.length > 1 && (
                          <button type="button" className="btn quiet sm" aria-label={t('warehouse.receipt.removeRoll')} onClick={() => set(g.key, { units: g.units.filter((x) => x.key !== u.key) })}>
                            <Icon name="x" />
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="row-btns">
                <button type="button" className="btn quiet sm" onClick={() => set(g.key, { units: [...g.units, emptyUnit()] })}>
                  <Icon name="plus" />
                  {t('warehouse.receipt.addRoll')}
                </button>
                {groups.length > 1 && (
                  <button type="button" className="btn quiet sm danger" onClick={() => setGroups((gs) => gs.filter((x) => x.key !== g.key))}>
                    {t('warehouse.receipt.removeGroup')}
                  </button>
                )}
              </div>
            </fieldset>
          );
        })}
        <button type="button" className="btn" onClick={() => setGroups((gs) => [...gs, emptyGroup(gs[gs.length - 1]?.category)])}>
          <Icon name="plus" />
          {t('warehouse.receipt.addGroup')}
        </button>
        <Field label={<>{t('warehouse.receipt.note')} <span className="opt">— {t('clients.form.optional')}</span></>}>
          {(id) => (
            <div className="inp">
              <input id={id} maxLength={300} autoComplete="off" value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
          )}
        </Field>
        <p className="total-line">
          {t('warehouse.receipt.total', { count: allUnits.length, kg: fmtKg(sumKg(allUnits.map((u) => u.weight)).toFixed(1)) })}
        </p>
        {badWeight && <p className="err">{t('warehouse.receipt.badWeight')}</p>}
        {dup ? <p className="err">{t('warehouse.receipt.duplicate', { numbers: dup })}</p> : <ErrorNote error={save.error} />}
        <div className="row-btns">
          <button type="submit" className="btn primary" disabled={!ready || save.isPending}>
            {t('warehouse.receipt.send')}
          </button>
        </div>
      </form>
    </section>
  );
}

// ---------- Карточка поступления и приёмка (склад, С5-3) ----------

function ReceiptCard({ receipt, me, onBack, onUnit }: { receipt: ReceiptView; me: Me; onBack: () => void; onUnit: (id: string) => void }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const canConfirm = hasPermission(me, 'receiving.confirm') && receipt.status === 'awaiting';
  const canCancel = hasPermission(me, 'receiving.enter') && receipt.status === 'awaiting';
  const units = receipt.groups.flatMap((g) => g.units);
  const [actual, setActual] = useState<Record<string, string>>(() => Object.fromEntries(units.map((u) => [u.id, u.declaredKg.replace(/\.0$/, '')])));
  const [missing, setMissing] = useState<Record<string, boolean>>({});
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['receipts'] });
    await qc.invalidateQueries({ queryKey: ['stock'] });
  };
  const confirm = useMutation({
    mutationFn: () => api.confirmReceipt(receipt.id, units.map((u) => ({ unitId: u.id, actualKg: missing[u.id] ? null : actual[u.id]!.trim() }))),
    onSuccess: refresh,
  });
  const cancel = useMutation({ mutationFn: () => api.cancelReceipt(receipt.id), onSuccess: refresh });
  const bad = units.some((u) => !missing[u.id] && ((parseKg(actual[u.id] ?? '') ?? 0) <= 0));
  const diffs = units.filter((u) => missing[u.id] || parseKg(actual[u.id] ?? '') !== parseKg(u.declaredKg)).length;
  const actualSum = units.filter((u) => !missing[u.id]).reduce((s, u) => s + (parseKg(actual[u.id] ?? '') ?? 0), 0) / 10;

  return (
    <section className="panel client-card" aria-labelledby="rc-title">
      <div className="pass">
        <button type="button" className="btn quiet sm back" onClick={onBack}>
          <Icon name="back" />
          {t('warehouse.receipt.back')}
        </button>
        <h2 id="rc-title">{receipt.number}</h2>
        <div className="pass-line">
          <span className={`badge ${receipt.status === 'confirmed' ? 'ok' : receipt.status === 'awaiting' ? 'wait' : 'bad'}`}>
            <i aria-hidden="true" />
            {t(`warehouse.receipt.status.${receipt.status}`)}
          </span>
          <span>{[formatDateTime(receipt.createdAt, i18n.language), receipt.createdBy].filter(Boolean).join(' · ')}</span>
        </div>
        {receipt.note && <p className="muted small">{receipt.note}</p>}
        {receipt.status === 'confirmed' && (
          <p className={receipt.discrepancies ? 'warn-text' : 'ok-note'}>
            {receipt.discrepancies
              ? t('warehouse.receipt.discrepancies', { count: receipt.discrepancies, declared: fmtKg(receipt.declaredKg), actual: fmtKg(receipt.actualKg ?? 0) })
              : t('warehouse.receipt.noDiscrepancies', { kg: fmtKg(receipt.actualKg ?? 0) })}
          </p>
        )}
      </div>
      {canConfirm && <p className="pb muted small check-lead">{t('warehouse.receipt.checkLead')}</p>}
      {receipt.groups.map((g) => (
        <section key={g.id} className="sec" aria-label={g.label}>
          <div className="sec-h">
            <h3>
              {g.label} · {g.format}
            </h3>
            {g.costPerKgUsd && <span className="cl">${g.costPerKgUsd} / {t('stock.kg')}</span>}
          </div>
          <ul className="items">
            {g.units.map((u) => {
              const changed = receipt.status === 'confirmed' && (u.state === 'not_received' || u.actualKg !== u.declaredKg);
              return (
                <li key={u.id} className={`item wrap${missing[u.id] ? ' off' : ''}`}>
                  <div className="item-main">
                    {receipt.status === 'confirmed' && u.state !== 'not_received' ? (
                      <button type="button" className="kg-link strong" onClick={() => onUnit(u.id)}>
                        {u.number}
                      </button>
                    ) : (
                      <b>{u.number}</b>
                    )}
                    <span className="cl">
                      {[u.factoryNumber, `${t('warehouse.receipt.declared')}: ${fmtKg(u.declaredKg)} ${t('stock.kg')}`].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                  {canConfirm ? (
                    <div className="accept">
                      <div className="inp">
                        <input
                          inputMode="decimal"
                          autoComplete="off"
                          aria-label={`${t('warehouse.receipt.actual')} ${u.number}`}
                          disabled={missing[u.id]}
                          aria-invalid={(!missing[u.id] && (parseKg(actual[u.id] ?? '') ?? 0) <= 0) || undefined}
                          value={missing[u.id] ? '' : actual[u.id]}
                          onChange={(e) => setActual((a) => ({ ...a, [u.id]: e.target.value }))}
                        />
                        <span className="u">{t('stock.kg')}</span>
                      </div>
                      <label className="check">
                        <input type="checkbox" checked={!!missing[u.id]} onChange={(e) => setMissing((m) => ({ ...m, [u.id]: e.target.checked }))} />
                        <span>{t('warehouse.receipt.missing')}</span>
                      </label>
                    </div>
                  ) : (
                    <span className={`mv-num${changed ? ' warn-text' : ''}`}>
                      {u.state === 'not_received' ? t('stock.states.not_received') : u.actualKg ? `${fmtKg(u.actualKg)} ${t('stock.kg')}` : `${fmtKg(u.declaredKg)} ${t('stock.kg')}`}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {canConfirm && (
        <div className="pb confirm-box">
          <p className="total-line">
            {t('warehouse.receipt.actualTotal', { kg: fmtKg(actualSum.toFixed(1)), declared: fmtKg(receipt.declaredKg) })}
            {diffs > 0 && <span className="warn-text"> · {t('warehouse.receipt.diffCount', { count: diffs })}</span>}
          </p>
          <ErrorNote error={confirm.error} />
          <button type="button" className="btn primary" disabled={bad || confirm.isPending} onClick={() => confirm.mutate()}>
            <Icon name="check" />
            {t('warehouse.receipt.confirm')}
          </button>
        </div>
      )}
      {canCancel && (
        <div className="pb confirm-box">
          <ErrorNote error={cancel.error} />
          <button type="button" className="btn danger sm" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
            {t('warehouse.receipt.cancel')}
          </button>
        </div>
      )}
    </section>
  );
}

function ReceiptsTab({ me, selected, onOpen }: { me: Me; selected: string | null; onOpen: (id: string) => void }) {
  const { t, i18n } = useTranslation();
  const awaiting = useQuery({ queryKey: ['receipts', 'awaiting'], queryFn: ({ signal }) => api.receipts('awaiting', signal), refetchInterval: 30_000 });
  const done = useQuery({ queryKey: ['receipts', 'done'], queryFn: ({ signal }) => api.receipts('done', signal) });
  const line = (r: ReceiptView) => (
    <tr key={r.id} className={`click${r.id === selected ? ' sel' : ''}`} onClick={() => onOpen(r.id)}>
      <td>
        <button
          type="button"
          className="rowlink"
          onClick={(e) => {
            e.stopPropagation();
            onOpen(r.id);
          }}
        >
          {r.number}
        </button>
        <span className="cl sub">{[formatDateTime(r.createdAt, i18n.language), r.createdBy].filter(Boolean).join(' · ')}</span>
      </td>
      <td className="cl wrap-cell hide-n">{shortLabels(r.groups.map((g) => g.label), t)}</td>
      <td className="num">
        {r.unitsCount} · {fmtKg(r.actualKg ?? r.declaredKg)} {t('stock.kg')}
        {r.status === 'confirmed' && r.discrepancies > 0 && <span className="warn-text sub">{t('warehouse.receipt.diffCount', { count: r.discrepancies })}</span>}
        {r.status === 'cancelled' && <span className="cl sub">{t('warehouse.receipt.status.cancelled')}</span>}
      </td>
    </tr>
  );
  const table = (rows: ReceiptView[]) => (
    <table className="rt">
      <tbody>{rows.map(line)}</tbody>
    </table>
  );
  return (
    <>
      <h3 className="list-h">
        {hasPermission(me, 'receiving.confirm') ? t('warehouse.receipt.toCheck') : t('warehouse.receipt.awaiting')}
      </h3>
      <ErrorNote error={awaiting.error} />
      {awaiting.isSuccess && awaiting.data.length === 0 && <p className="pb muted">{t('warehouse.receipt.noneAwaiting')}</p>}
      {awaiting.data && awaiting.data.length > 0 && table(awaiting.data)}
      <h3 className="list-h">{t('warehouse.receipt.recent')}</h3>
      {done.data && done.data.length === 0 && <p className="pb muted">{t('warehouse.receipt.noneDone')}</p>}
      {done.data && done.data.length > 0 && table(done.data)}
    </>
  );
}

// ---------- Выдача (Р-06) и резервы (С5-4) ----------

/** Заведующий складом выдаёт заказы; главный менеджер видит резервы и продлевает их (С5-4, З6-1). */
function IssueTab({ me }: { me: Me }) {
  if (hasPermission(me, 'issue.goods')) return <IssueOrders />;
  return <ReservationsList me={me} />;
}

function ReservationsList({ me }: { me: Me }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['reservations'], queryFn: ({ signal }) => api.reservations(signal), refetchInterval: 30_000 });
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['reservations'] });
    await qc.invalidateQueries({ queryKey: ['stock'] });
  };
  const issue = useMutation({ mutationFn: (id: string) => api.issueReservation(id), onSuccess: refresh });
  const extend = useMutation({
    mutationFn: ({ id, days }: { id: string; days: number }) => api.extendReservation(id, new Date(Date.now() + days * 86_400_000).toISOString()),
    onSuccess: refresh,
  });
  const cancel = useMutation({
    mutationFn: (id: string) => api.cancelReservation(id, reason),
    onSuccess: async () => {
      setCancelling(null);
      setReason('');
      await refresh();
    },
  });
  const canIssue = hasPermission(me, 'issue.goods');
  const canDecide = hasPermission(me, 'approvals.decide');
  return (
    <>
      <p className="pb muted small rules">{t('warehouse.issue.lead')}</p>
      <ErrorNote error={q.error ?? issue.error ?? extend.error ?? cancel.error} />
      {q.isSuccess && q.data.length === 0 && <p className="pb muted">{t('warehouse.issue.empty')}</p>}
      <ul className="items pad">
        {q.data?.map((r) => (
          <li key={r.id} className="item wrap">
            <div className="item-main">
              <b>
                {r.label} · {r.format}
              </b>
              <span className="cl">
                {[
                  r.kind === 'weight' ? t('warehouse.issue.forSheets', { kg: fmtKg(r.weightKg) }) : `${r.units.map((u) => `${u.number} (${fmtKg(u.weightKg)})`).join(', ')} = ${fmtKg(r.weightKg)} ${t('stock.kg')}`,
                  r.orderRef,
                  r.note,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
              <span className={r.expired ? 'warn-text small' : 'cl'}>
                {r.expired
                  ? t('warehouse.issue.expired')
                  : r.expiresAt
                    ? t('warehouse.issue.until', { date: formatDateTime(r.expiresAt, i18n.language) })
                    : t('orders.reserve.noTerm')}
              </span>
            </div>
            <div className="item-full row-btns">
              {canIssue && r.kind === 'units' && !r.orderId && (
                <button type="button" className="btn sm" disabled={issue.isPending} onClick={() => issue.mutate(r.id)}>
                  <Icon name="truck" />
                  {t('warehouse.issue.issue')}
                </button>
              )}
              {r.orderId && (
                <a className="btn quiet sm" href={`#/orders?id=${r.orderId}`}>
                  {t('orders.openOrder')}
                </a>
              )}
              {canDecide && r.expiresAt && <span className="cl ext-label">{t('warehouse.issue.extendLabel')}</span>}
              {canDecide &&
                r.expiresAt &&
                [1, 3, 7].map((d) => (
                  <button key={d} type="button" className="btn quiet sm" disabled={extend.isPending} onClick={() => extend.mutate({ id: r.id, days: d })}>
                    {t('warehouse.issue.extend', { count: d })}
                  </button>
                ))}
              {canDecide && !r.orderId && cancelling !== r.id && (
                <button type="button" className="btn quiet sm danger" onClick={() => setCancelling(r.id)}>
                  {t('warehouse.issue.cancel')}
                </button>
              )}
            </div>
            {cancelling === r.id && (
              <div className="item-full confirm-line">
                <div className="inp">
                  <input autoFocus maxLength={300} placeholder={t('warehouse.issue.reason')} aria-label={t('warehouse.issue.reason')} value={reason} onChange={(e) => setReason(e.target.value)} />
                </div>
                <div className="row-btns">
                  <button type="button" className="btn danger sm" disabled={reason.trim().length < 2 || cancel.isPending} onClick={() => cancel.mutate(r.id)}>
                    {t('warehouse.issue.cancel')}
                  </button>
                  <button type="button" className="btn sm" onClick={() => setCancelling(null)}>
                    {t('common.cancel')}
                  </button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

// ---------- Корректировка (№33, №141–142) ----------

function CorrectionsTab({ me, onUnit }: { me: Me; onUnit: (id: string) => void }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const canEnter = hasPermission(me, 'stock_adjust.enter');
  const canDecide = hasPermission(me, 'stock_adjust.confirm');
  const pending = useQuery({ queryKey: ['corrections', 'awaiting'], queryFn: ({ signal }) => api.corrections('awaiting', signal) });
  const done = useQuery({ queryKey: ['corrections', 'done'], queryFn: ({ signal }) => api.corrections('done', signal) });
  const [q, setQ] = useState('');
  const [unitId, setUnitId] = useState('');
  const [newKg, setNewKg] = useState('');
  const [reason, setReason] = useState('');
  const [kind, setKind] = useState<CorrectionKind>('stock');
  const found = useQuery({ queryKey: ['findUnit', q], queryFn: ({ signal }) => api.findUnit(q, signal), enabled: canEnter && q.trim().length >= 2 });
  const picked = useMemo(() => found.data?.find((u) => u.id === unitId), [found.data, unitId]);
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['corrections'] });
    await qc.invalidateQueries({ queryKey: ['stock'] });
    await qc.invalidateQueries({ queryKey: ['unit'] });
  };
  const request = useMutation({
    mutationFn: () => api.requestCorrection({ unitId, newKg: newKg.trim(), reason: reason.trim(), kind }),
    onSuccess: async () => {
      setUnitId('');
      setNewKg('');
      setReason('');
      setKind('stock');
      setQ('');
      await refresh();
    },
  });
  const decide = useMutation({ mutationFn: ({ id, ok }: { id: string; ok: boolean }) => api.decideCorrection(id, ok, null), onSuccess: refresh });
  const newOk = parseKg(newKg) !== null;

  return (
    <>
      {canEnter && (
        <form
          className="pb form corr-form"
          onSubmit={(e) => {
            e.preventDefault();
            request.mutate();
          }}
          noValidate
        >
          <p className="muted small">{t('warehouse.corr.lead')}</p>
          <Field label={t('warehouse.corr.find')}>
            {(id) => (
              <div className="inp">
                <input id={id} autoComplete="off" placeholder="R-000123" value={q} onChange={(e) => { setQ(e.target.value); setUnitId(''); }} />
              </div>
            )}
          </Field>
          {found.data && !picked && (
            <ul className="items">
              {found.data.length === 0 && <li className="muted small">{t('warehouse.corr.notFound')}</li>}
              {found.data.map((u) => (
                <li key={u.id} className="item">
                  <div className="item-main">
                    <b>{u.number}</b>
                    <span className="cl">{u.label} · {t(`stock.states.${u.state}`)}</span>
                  </div>
                  <span className="mv-num">{fmtKg(u.currentKg)} {t('stock.kg')}</span>
                  <button type="button" className="btn sm" disabled={u.state !== 'free' && u.state !== 'used_up'} onClick={() => setUnitId(u.id)}>
                    {t('warehouse.corr.pick')}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {picked && (
            <>
              <p className="total-line">
                {picked.number} · {picked.label} · {t('warehouse.corr.now', { kg: fmtKg(picked.currentKg) })}
              </p>
              {/* Л-13: складское расхождение и ошибка остатка резчика — разные случаи */}
              <div className="filters" role="radiogroup" aria-label={t('warehouse.corr.kind')}>
                {(['stock', 'production'] as const).map((k) => (
                  <button key={k} type="button" role="radio" className="chip" aria-checked={kind === k} aria-pressed={kind === k} onClick={() => setKind(k)}>
                    {t(`warehouse.corr.kinds.${k}`)}
                  </button>
                ))}
              </div>
              <p className="muted small">{t(`warehouse.corr.kindHint.${kind}`)}</p>
              <div className="grid2">
                <Field label={t('warehouse.corr.newKg')}>
                  {(id) => (
                    <div className="inp">
                      <input id={id} inputMode="decimal" autoComplete="off" value={newKg} onChange={(e) => setNewKg(e.target.value)} />
                      <span className="u">{t('stock.kg')}</span>
                    </div>
                  )}
                </Field>
                <Field label={t('warehouse.corr.reason')}>
                  {(id) => (
                    <div className="inp">
                      <input id={id} maxLength={300} autoComplete="off" value={reason} onChange={(e) => setReason(e.target.value)} />
                    </div>
                  )}
                </Field>
              </div>
              <ErrorNote error={request.error} />
              <div className="row-btns">
                <button type="submit" className="btn primary" disabled={!newOk || reason.trim().length < 3 || request.isPending}>
                  {t('warehouse.corr.send')}
                </button>
              </div>
            </>
          )}
        </form>
      )}
      <h3 className="list-h">{t('warehouse.corr.pending')}</h3>
      <ErrorNote error={decide.error} />
      {pending.data && pending.data.length === 0 && <p className="pb muted">{t('warehouse.corr.nonePending')}</p>}
      <ul className="items pad">
        {pending.data?.map((c) => (
          <li key={c.id} className="item wrap">
            <div className="item-main">
              <button type="button" className="kg-link strong" onClick={() => onUnit(c.unitId)}>
                {c.unitNumber}
              </button>
              <span className="cl">{c.label}</span>
              <span>
                {fmtKg(c.expectedKg)} → <b>{fmtKg(c.newKg)}</b> {t('stock.kg')} ({c.diffKg}) · {c.reason}
              </span>
              <span className="cl">
                {t(`warehouse.corr.kinds.${c.kind}`)}
                {c.orders.length > 0 && ` · ${t('warehouse.corr.ordersKept', { orders: c.orders.join(', ') })}`}
              </span>
              <span className="cl">{[formatDateTime(c.requestedAt, i18n.language), c.requestedBy].filter(Boolean).join(' · ')}</span>
            </div>
            {canDecide && (
              <div className="item-full row-btns">
                <button type="button" className="btn sm" disabled={decide.isPending} onClick={() => decide.mutate({ id: c.id, ok: true })}>
                  <Icon name="check" />
                  {t('warehouse.corr.confirm')}
                </button>
                <button type="button" className="btn sm danger" disabled={decide.isPending} onClick={() => decide.mutate({ id: c.id, ok: false })}>
                  {t('warehouse.corr.reject')}
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      <h3 className="list-h">{t('warehouse.corr.done')}</h3>
      <ul className="items pad">
        {done.data?.map((c) => (
          <li key={c.id} className="item">
            <div className="item-main">
              <b>{c.unitNumber}</b>
              <span className="cl">
                {fmtKg(c.expectedKg)} → {fmtKg(c.newKg)} {t('stock.kg')} ({c.diffKg}) · {t(`warehouse.corr.kinds.${c.kind}`)} · {c.reason} · {c.decidedBy}
              </span>
            </div>
            <span className={c.status === 'confirmed' ? 'badge ok' : 'badge bad'}>
              <i aria-hidden="true" />
              {t(`warehouse.corr.status.${c.status}`)}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

// ---------- Экран ----------

/**
 * Экран 7 «Склад» (ТЗ 1.1, раздел 6): поступление, выдача, корректировка.
 * Каждый видит только свои действия: главный менеджер вводит поступления и подтверждает
 * корректировки, заведующий складом принимает, выдаёт и вводит корректировки.
 */
export function WarehouseScreen({ me, panel, setPanel }: { me: Me; panel: WarehousePanel; setPanel: (p: WarehousePanel) => void }) {
  const { t } = useTranslation();
  const tabs: Tab[] = [
    ...(hasPermission(me, 'receiving.enter') || hasPermission(me, 'receiving.confirm') ? (['receipts'] as Tab[]) : []),
    ...(hasPermission(me, 'issue.goods') || hasPermission(me, 'approvals.decide') ? (['issue'] as Tab[]) : []),
    ...(hasPermission(me, 'stock_adjust.enter') || hasPermission(me, 'stock_adjust.confirm') ? (['corrections'] as Tab[]) : []),
  ];
  // #/warehouse?tab=issue — ссылка «К выдаче» из «Моих дел».
  const wanted = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('tab') as Tab | null;
  const [tab, setTab] = useState<Tab>(wanted && tabs.includes(wanted) ? wanted : (tabs[0] ?? 'receipts'));
  const receipts = useQuery({
    queryKey: ['receipts', 'all'],
    queryFn: async ({ signal }) => [...(await api.receipts('awaiting', signal)), ...(await api.receipts('done', signal))],
    enabled: panel.kind === 'receipt',
  });
  const selected = panel.kind === 'receipt' ? receipts.data?.find((r) => r.id === panel.id) : undefined;

  return (
    <div className={`cols side clients warehouse${panel.kind !== 'none' ? ' has-card' : ''}`}>
      <section className="panel list-panel" aria-label={t('nav.warehouse')}>
        <div className="tabs" role="tablist">
          {tabs.map((x) => (
            <button key={x} type="button" role="tab" aria-selected={tab === x} onClick={() => setTab(x)}>
              {t(`warehouse.tabs.${x}`)}
            </button>
          ))}
        </div>
        {tab === 'receipts' && <ReceiptsTab me={me} selected={panel.kind === 'receipt' ? panel.id : null} onOpen={(id) => setPanel({ kind: 'receipt', id })} />}
        {tab === 'issue' && <IssueTab me={me} />}
        {tab === 'corrections' && <CorrectionsTab me={me} onUnit={(id) => setPanel({ kind: 'unit', id })} />}
      </section>
      <div className="side-col">
        {panel.kind === 'newReceipt' && <ReceiptForm onDone={(id) => setPanel({ kind: 'receipt', id })} />}
        {panel.kind === 'receipt' && selected && (
          <ReceiptCard key={`${selected.id}-${selected.status}`} receipt={selected} me={me} onBack={() => setPanel({ kind: 'none' })} onUnit={(id) => setPanel({ kind: 'unit', id })} />
        )}
        {panel.kind === 'receipt' && !selected && <section className="panel"><p className="pb muted">{t('common.loading')}</p></section>}
        {panel.kind === 'unit' && <UnitCard key={panel.id} id={panel.id} onBack={() => setPanel({ kind: 'none' })} />}
        {panel.kind === 'none' && (
          <section className="panel empty-side">
            <p className="pb muted">{t('warehouse.pickHint')}</p>
          </section>
        )}
      </div>
    </div>
  );
}
