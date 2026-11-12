import { RETURN_KINDS, type ReturnKind, type WaybillView } from '@mars/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, pdfUrl } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote, Field } from '../../ui';
import { Money, fmtSum, fmtWeight } from './parts';

const TONE: Record<WaybillView['status'], string> = { draft: 'wait', returned: 'bad', issued: 'ok', cancelled: '' };

export function WaybillBadge({ status }: { status: WaybillView['status'] }) {
  const { t } = useTranslation();
  return (
    <span className={`badge ${TONE[status]}`}>
      <i aria-hidden="true" />
      {t(`mg.wb.status.${status}`)}
    </span>
  );
}

/**
 * Печать запрещена, пока в документе не заполнены обязательные реквизиты компании (docs/22, п. 5):
 * показываем, каких именно не хватает. Сервер проверяет то же самое.
 */
export function RequisitesMissing({ missing }: { missing: readonly string[] }) {
  const { t } = useTranslation();
  return (
    <p className="err" role="alert">
      <Icon name="alert" />
      {t('mg.req.blocked', { fields: missing.map((f) => t(`mg.settings.f.${f}`)).join(', ') })}
    </p>
  );
}

/** Ссылки на печать: 2 экземпляра в одном PDF, язык документа — по выбору (У9-1). */
export function PrintLinks({ path, missing = [] }: { path: string; missing?: readonly string[] }) {
  const { t } = useTranslation();
  if (missing.length) return <RequisitesMissing missing={missing} />;
  return (
    <div className="row-btns">
      <a className="btn sm" href={pdfUrl(path, 'ru')} target="_blank" rel="noopener">
        <Icon name="printer" />
        {t('mg.wb.printRu')}
      </a>
      <a className="btn sm" href={pdfUrl(path, 'uz-Latn')} target="_blank" rel="noopener">
        <Icon name="printer" />
        {t('mg.wb.printUz')}
      </a>
    </div>
  );
}

const lineQty = (l: WaybillView['lines'][number], t: (k: string, o?: Record<string, unknown>) => string) =>
  l.sheets ? t('mg.wb.sheetsN', { n: fmtSum(l.sheets) }) : l.packs ? t('mg.wb.packsN', { n: fmtSum(l.packs) }) : t('mg.wb.rollsN', { n: l.units.length });

/**
 * Накладная (У9-5…У9-7, У9-18…У9-21): склад проверяет и нажимает «Выдано» с отметкой подписи или
 * возвращает менеджеру с причиной; менеджер отменяет черновик или оформляет корректировку данных.
 */
export function WaybillCard({ id, compact }: { id: string; compact?: boolean }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['waybill', id], queryFn: ({ signal }) => api.waybill(id, signal) });
  const [mode, setMode] = useState<'none' | 'back' | 'cancel' | 'correct'>('none');
  const refresh = async () => {
    setMode('none');
    await Promise.all(['waybill', 'waybills', 'order', 'orders', 'ordersToIssue', 'stock', 'waybillAttention', 'finance'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
  };
  const issue = useMutation({ mutationFn: () => api.issueWaybill(id), onSuccess: refresh, onError: () => void qc.invalidateQueries({ queryKey: ['waybill', id] }) });
  const w = q.data;
  if (!w) return q.isError ? <ErrorNote error={q.error} /> : <p className="muted">{t('common.loading')}</p>;
  const when = (iso: string) => formatDateTime(iso, i18n.language);
  const corrected = w.driver.plate !== w.originalDriver.plate || w.driver.name !== w.originalDriver.name || w.driver.phone !== w.originalDriver.phone;
  return (
    <div className={`wb-card${compact ? ' compact' : ''}`}>
      <div className="wb-head">
        <div>
          <b className="wb-no">{t('mg.wb.titleN', { n: w.number })}</b>
          <span className="cl">
            {w.clientName} · {t('mg.wb.orders')}: {w.orders.map((o) => o.number).join(', ')}
          </span>
        </div>
        <WaybillBadge status={w.status} />
      </div>
      <dl className="kv wb-kv">
        <div>
          <dt>{t('mg.wb.driver')}</dt>
          <dd>
            {w.driver.name} · +{w.driver.phone} · {w.driver.plate}
            {corrected && <span className="cl"> ({w.originalDriver.plate})</span>}
          </dd>
        </div>
        <div>
          <dt>{t('mg.wb.totalKg')}</dt>
          <dd>
            {fmtWeight(w.totalKg)} {t('stock.kg')} · <Money value={w.total} />
          </dd>
        </div>
      </dl>
      <ul className="wb-lines">
        {w.lines.map((l) => (
          <li key={l.lineId}>
            <span>
              <b>{l.label}</b> <span className="cl">· {l.format} · {l.orderNumber}</span>
              {l.units.length > 0 && <span className="cl wb-units">{l.units.map((u) => `${u.number} — ${fmtWeight(u.weightKg, 1)}`).join(', ')}</span>}
            </span>
            <span className="num">
              {lineQty(l, t)}
              {l.weightKg && ` · ${fmtWeight(l.weightKg)} ${t('stock.kg')}`}
            </span>
          </li>
        ))}
      </ul>
      {w.note && <p className="cl">{t('mg.wb.note')}: {w.note}</p>}
      <p className="cl">
        {t('mg.wb.createdBy', { name: w.createdBy ?? '—', at: when(w.createdAt) })}
        {w.issuedAt && ` · ${t('mg.wb.issuedBy', { name: w.issuedBy ?? '—', at: when(w.issuedAt) })}`}
        {w.signedCopy && ` · ${t('mg.wb.signed')}`}
      </p>
      {w.blocked && (
        <p className="err">
          <Icon name="alert" />
          {t('mg.wb.blocked', { orders: w.blocked.orders.map((b) => `${b.orderNumber} — ${fmtSum(b.notPaid)}`).join('; ') })}
        </p>
      )}
      {w.status === 'returned' && w.returnedKind && (
        <p className="err">
          <Icon name="alert" />
          {t('mg.wb.returnedWhy', { kind: t(`mg.wb.kind.${w.returnedKind}`), note: w.returnedNote ? ` — ${w.returnedNote}` : '' })}
        </p>
      )}
      {w.status === 'cancelled' && w.cancelReason && <p className="cl">{t('mg.wb.cancelledWhy', { reason: w.cancelReason })}</p>}
      <PrintLinks path={`/waybills/${w.id}/pdf`} missing={w.missingRequisites} />

      {w.can.issue && <IssueBox pending={issue.isPending} onIssue={() => issue.mutate()} />}
      <ErrorNote error={issue.error} />

      <div className="row-btns">
        {w.can.giveBack && mode === 'none' && (
          <button type="button" className="btn quiet sm" onClick={() => setMode('back')}>
            {t('mg.wb.giveBack')}
          </button>
        )}
        {w.can.cancel && mode === 'none' && (
          <button type="button" className="btn danger sm" onClick={() => setMode('cancel')}>
            {t('mg.wb.cancel')}
          </button>
        )}
        {w.can.correct && mode === 'none' && (
          <button type="button" className="btn quiet sm" onClick={() => setMode('correct')}>
            <Icon name="edit" />
            {t('mg.wb.correct')}
          </button>
        )}
      </div>
      {mode === 'back' && <GiveBack id={w.id} onDone={refresh} onClose={() => setMode('none')} />}
      {mode === 'cancel' && <CancelDraft id={w.id} onDone={refresh} onClose={() => setMode('none')} />}
      {mode === 'correct' && <Correct w={w} onDone={refresh} onClose={() => setMode('none')} />}
      {w.corrections.length > 0 && <Corrections w={w} onDone={refresh} />}
    </div>
  );
}

/** «Выдано» — только вместе с отметкой «Подписанный экземпляр получен» (У9-6). */
function IssueBox({ pending, onIssue }: { pending: boolean; onIssue: () => void }) {
  const { t } = useTranslation();
  const [signed, setSigned] = useState(false);
  return (
    <div className="wb-issue">
      <p className="cl">{t('mg.wb.issueLead')}</p>
      <label className="check">
        <input type="checkbox" checked={signed} onChange={(e) => setSigned(e.target.checked)} />
        <span>{t('mg.wb.signed')}</span>
      </label>
      <button type="button" className="btn primary" disabled={!signed || pending} onClick={onIssue}>
        <Icon name="truck" />
        {t('mg.wb.issue')}
      </button>
    </div>
  );
}

function GiveBack({ id, onDone, onClose }: { id: string; onDone: () => void; onClose: () => void }) {
  const { t } = useTranslation();
  const [kind, setKind] = useState<ReturnKind | ''>('');
  const [note, setNote] = useState('');
  const m = useMutation({ mutationFn: () => api.returnWaybill(id, kind as ReturnKind, note.trim() || null), onSuccess: onDone });
  return (
    <div className="confirm-box form">
      <p className="cl">{t('mg.wb.giveBackLead')}</p>
      <div className="seg-ctl wrap" role="group" aria-label={t('mg.wb.giveBack')}>
        {RETURN_KINDS.map((k) => (
          <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}>
            {t(`mg.wb.kind.${k}`)}
          </button>
        ))}
      </div>
      <Field label={t('mg.wb.kindNote')}>
        {(fid) => (
          <div className="inp">
            <input id={fid} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        )}
      </Field>
      <div className="row-btns">
        <button type="button" className="btn sm" disabled={!kind || (kind === 'other' && note.trim().length < 3) || m.isPending} onClick={() => m.mutate()}>
          {t('mg.wb.giveBack')}
        </button>
        <button type="button" className="btn quiet sm" onClick={onClose}>
          {t('common.cancel')}
        </button>
      </div>
      <ErrorNote error={m.error} />
    </div>
  );
}

function CancelDraft({ id, onDone, onClose }: { id: string; onDone: () => void; onClose: () => void }) {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  const m = useMutation({ mutationFn: () => api.cancelWaybill(id, reason.trim()), onSuccess: onDone });
  return (
    <div className="confirm-line">
      <div className="inp">
        <input autoFocus maxLength={300} placeholder={t('mg.wb.cancelReason')} aria-label={t('mg.wb.cancelReason')} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <div className="row-btns">
        <button type="button" className="btn sm danger" disabled={reason.trim().length < 3 || m.isPending} onClick={() => m.mutate()}>
          {t('mg.wb.cancel')}
        </button>
        <button type="button" className="btn quiet sm" onClick={onClose}>
          {t('common.cancel')}
        </button>
      </div>
      <ErrorNote error={m.error} />
    </div>
  );
}

/** Корректировка данных выданной накладной (У9-7): действует после подтверждения ГМ. */
function Correct({ w, onDone, onClose }: { w: WaybillView; onDone: () => void; onClose: () => void }) {
  const { t } = useTranslation();
  const [d, setD] = useState({ name: w.driver.name, phone: w.driver.phone, plate: w.driver.plate, note: w.note ?? '', reason: '' });
  const m = useMutation({ mutationFn: () => api.correctWaybill(w.id, { name: d.name, phone: d.phone, plate: d.plate, note: d.note.trim() || null, reason: d.reason.trim() }), onSuccess: onDone });
  const f = (k: keyof typeof d, label: string, extra: Record<string, unknown> = {}) => (
    <Field label={label}>
      {(id) => (
        <div className="inp">
          <input id={id} value={d[k]} onChange={(e) => setD({ ...d, [k]: e.target.value })} maxLength={300} {...extra} />
        </div>
      )}
    </Field>
  );
  return (
    <div className="confirm-box form">
      <p className="cl">{t('mg.wb.correctLead')}</p>
      <div className="grid2">
        {f('name', t('mg.wb.driverName'))}
        {f('phone', t('mg.wb.driverPhone'), { inputMode: 'tel' })}
        {f('plate', t('mg.wb.driverPlate'))}
        {f('note', t('mg.wb.note'))}
      </div>
      {f('reason', t('mg.wb.correctReason'))}
      <div className="row-btns">
        <button type="button" className="btn sm" disabled={d.reason.trim().length < 3 || m.isPending} onClick={() => m.mutate()}>
          {t('mg.wb.correctSend')}
        </button>
        <button type="button" className="btn quiet sm" onClick={onClose}>
          {t('common.cancel')}
        </button>
      </div>
      <ErrorNote error={m.error} />
    </div>
  );
}

function Corrections({ w, onDone }: { w: WaybillView; onDone: () => void }) {
  const { t } = useTranslation();
  const decide = useMutation({ mutationFn: (v: { id: string; approve: boolean }) => api.decideWaybillCorrection(v.id, v.approve, null), onSuccess: onDone });
  return (
    <div className="wb-corr">
      <h4 className="list-h">{t('mg.wb.corrections')}</h4>
      <ul className="items">
        {w.corrections.map((c) => (
          <li key={c.id} className="item wrap">
            <div className="item-main">
              <b>
                {t('mg.wb.corrLine', {
                  number: c.number,
                  from: `${c.oldValues.name}, ${c.oldValues.plate}`,
                  to: `${c.newValues.name}, ${c.newValues.plate}`,
                })}
              </b>
              <span className="cl">
                {c.reason} · {c.createdBy}
                {c.decidedBy && ` · ${c.decidedBy}`}
              </span>
            </div>
            <span className={`badge ${c.status === 'approved' ? 'ok' : c.status === 'rejected' ? 'bad' : 'wait'}`}>
              <i aria-hidden="true" />
              {t(`mg.wb.corrStatus.${c.status}`)}
            </span>
            <div className="item-full row-btns">
              {c.status === 'pending' && w.can.decideCorrection && (
                <>
                  <button type="button" className="btn sm" disabled={decide.isPending} onClick={() => decide.mutate({ id: c.id, approve: true })}>
                    <Icon name="check" />
                    {t('mg.wb.approve')}
                  </button>
                  <button type="button" className="btn quiet sm" disabled={decide.isPending} onClick={() => decide.mutate({ id: c.id, approve: false })}>
                    {t('mg.wb.reject')}
                  </button>
                </>
              )}
              {c.status === 'approved' && <PrintLinks path={`/waybills/${w.id}/corrections/${c.id}/pdf`} missing={w.missingRequisites} />}
            </div>
          </li>
        ))}
      </ul>
      <ErrorNote error={decide.error} />
    </div>
  );
}
