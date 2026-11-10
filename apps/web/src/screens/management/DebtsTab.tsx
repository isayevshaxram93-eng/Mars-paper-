import { hasPermission, type Me } from '@mars/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote, Field } from '../../ui';
import { Money, fmtSum } from '../orders/parts';
import { ClientMoney } from '../payments/ClientMoney';

/**
 * Напоминание в WhatsApp (У9-14…У9-16): номер — только из карточки клиента (по умолчанию «Оплата»),
 * текст по шаблону можно дополнить; программа открывает WhatsApp, отправляет сотрудник сам.
 */
export function ReminderBox({ clientId, onClose }: { clientId: string; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const draft = useQuery({ queryKey: ['reminderDraft', clientId], queryFn: ({ signal }) => api.reminderDraft(clientId, signal) });
  const history = useQuery({ queryKey: ['reminders', clientId], queryFn: ({ signal }) => api.reminders(clientId, signal) });
  const [contact, setContact] = useState<string | null | undefined>(undefined);
  const [lang, setLang] = useState<'ru' | 'uz'>(i18n.language === 'ru' ? 'ru' : 'uz');
  const [text, setText] = useState('');
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (draft.data) {
      setContact((c) => (c === undefined ? draft.data.defaultContactId : c));
      setText(draft.data.texts[lang]);
    }
  }, [draft.data, lang]);
  const open = useMutation({
    mutationFn: () => api.openReminder({ clientId, contactId: contact ?? null, locale: lang, text: text.trim() }),
    onSuccess: async (r) => {
      window.open(r.url, '_blank', 'noopener');
      setOpened(true);
      await qc.invalidateQueries({ queryKey: ['reminders', clientId] });
    },
  });
  const d = draft.data;
  if (!d) return draft.isError ? <ErrorNote error={draft.error} /> : <p className="muted">{t('common.loading')}</p>;
  return (
    <div className="confirm-box form wa-box">
      <b>{t('mg.wa.title')}</b>
      <p className="cl">{t('mg.wa.lead')}</p>
      {d.debt === 0 && <p className="note info">{t('mg.wa.noDebt')}</p>}
      <fieldset className="wb-pick">
        <legend className="lbl">{t('mg.wa.phone')}</legend>
        {d.phones.map((p) => (
          <label key={p.contactId ?? 'main'} className="check">
            <input type="radio" name={`wa-${clientId}`} checked={contact === p.contactId} onChange={() => setContact(p.contactId)} />
            <span>
              <b>+{p.phone.replace(/\D/g, '')}</b> <span className="cl">· {p.contactId ? p.label : t('mg.wa.main')}{p.payment ? ` · ${t('mg.wa.payment')}` : ''}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="fld">
        <span className="lbl">{t('mg.wa.lang')}</span>
        <div className="seg-ctl" role="group" aria-label={t('mg.wa.lang')}>
          <button type="button" aria-pressed={lang === 'ru'} onClick={() => setLang('ru')}>
            RU
          </button>
          <button type="button" aria-pressed={lang === 'uz'} onClick={() => setLang('uz')}>
            UZ
          </button>
        </div>
      </div>
      <Field label={t('mg.wa.text')}>
        {(id) => (
          <div className="inp">
            <textarea id={id} rows={4} maxLength={1500} lang={lang === 'ru' ? 'ru' : 'uz-Latn'} value={text} onChange={(e) => setText(e.target.value)} />
          </div>
        )}
      </Field>
      <div className="row-btns">
        <button type="button" className="btn primary" disabled={open.isPending || text.trim().length < 5 || contact === undefined} onClick={() => open.mutate()}>
          <Icon name="message" />
          {t('mg.wa.open')}
        </button>
        <button type="button" className="btn quiet" onClick={onClose}>
          {t('common.cancel')}
        </button>
        {opened && (
          <span className="ok-note" role="status">
            <Icon name="check" />
            {t('mg.wa.opened')}
          </span>
        )}
      </div>
      <ErrorNote error={open.error} />
      <span className="lbl">{t('mg.wa.history')}</span>
      {history.data && history.data.length === 0 && <p className="muted small">{t('mg.wa.noHistory')}</p>}
      <ul className="items">
        {history.data?.map((h) => (
          <li key={h.id} className="item">
            <div className="item-main">
              <span className="cl">{t('mg.wa.line', { at: formatDateTime(h.at, i18n.language), by: h.by ?? '—', phone: h.phone, status: t('mg.wa.opened') })}</span>
              <span>{h.text}</span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Контроль задолженностей (план 9.6): должники, просрочка по срокам, деньги клиента, напоминание. */
export function DebtsTab({ me }: { me: Me }) {
  const { t, i18n } = useTranslation();
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [managerId, setManagerId] = useState('');
  const [open, setOpen] = useState<{ id: string; mode: 'money' | 'wa' } | null>(null);
  const q = useQuery({ queryKey: ['debtors', managerId, overdueOnly], queryFn: ({ signal }) => api.debtors({ managerId: managerId || undefined, overdueOnly }, signal), refetchInterval: 60_000 });
  const managers = [...new Map((q.data ?? []).filter((d) => d.managerId).map((d) => [d.managerId!, d.managerName ?? ''])).entries()];
  const all = hasPermission(me, 'reports.all') || hasPermission(me, 'reports.finance');
  const total = (q.data ?? []).reduce((s, d) => s + d.debt, 0);
  const overdue = (q.data ?? []).reduce((s, d) => s + d.overdue, 0);
  return (
    <section className="panel" aria-labelledby="debts-title">
      <div className="ph">
        <h2 id="debts-title">{t('mg.debts.title')}</h2>
      </div>
      <p className="pb lead-in">{t('mg.debts.lead')}</p>
      <div className="pb money-tiles">
        <div className={total > 0 ? 'tile bad' : 'tile'}>
          <span className="lbl">{t('mg.debts.debt')}</span>
          <Money value={total} />
        </div>
        <div className={overdue > 0 ? 'tile bad' : 'tile'}>
          <span className="lbl">{t('mg.debts.overdue')}</span>
          <Money value={overdue} />
        </div>
      </div>
      <div className="pb filters">
        <button type="button" className="chip" aria-pressed={overdueOnly} onClick={() => setOverdueOnly((v) => !v)}>
          {t('mg.rep.overdueOnly')}
        </button>
        {all && managers.length > 1 && (
          <span className="inp inline-sel">
            <select aria-label={t('mg.rep.manager')} value={managerId} onChange={(e) => setManagerId(e.target.value)}>
              <option value="">{t('mg.rep.allManagers')}</option>
              {managers.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </span>
        )}
      </div>
      <ErrorNote error={q.error} />
      {q.isSuccess && q.data.length === 0 && <p className="pb muted">{t('mg.debts.none')}</p>}
      <ul className="items pad">
        {q.data?.map((d) => (
          <li key={d.clientId} className="item wrap">
            <div className="item-main">
              <b>
                {d.clientName} · <Money value={d.debt} />
              </b>
              <span className="cl">
                {d.managerName ?? '—'}
                {d.nearestDue && ` · ${t('mg.debts.nearest', { date: formatDateTime(d.nearestDue, i18n.language).split(',')[0] })}`}
                {` · ${t('mg.debts.limit', { limit: fmtSum(d.limit), used: fmtSum(d.used) })}`}
              </span>
              {d.overdue > 0 && (
                <span className="cl err-text">
                  {t('mg.debts.overdue')}: {fmtSum(d.overdue)} · {t('mg.debts.days', { n: d.overdueDays })} ·{' '}
                  {(['d30', 'd60', 'd60plus'] as const)
                    .filter((k) => d.buckets[k] > 0)
                    .map((k) => `${t(`mg.rep.bucket.${k}`)}: ${fmtSum(d.buckets[k])}`)
                    .join(' · ')}
                </span>
              )}
            </div>
            {d.overdue > 0 && (
              <span className="badge bad">
                <i aria-hidden="true" />
                {t('fin.overdueBadge')}
              </span>
            )}
            <div className="item-full row-btns">
              <button type="button" className="btn sm" aria-expanded={open?.id === d.clientId && open.mode === 'money'} onClick={() => setOpen(open?.id === d.clientId && open.mode === 'money' ? null : { id: d.clientId, mode: 'money' })}>
                <Icon name="wallet" />
                {open?.id === d.clientId && open.mode === 'money' ? t('mg.debts.hide') : t('mg.debts.open')}
              </button>
              {d.canRemind && (
                <button type="button" className="btn sm" onClick={() => setOpen({ id: d.clientId, mode: 'wa' })}>
                  <Icon name="message" />
                  {t('mg.debts.remind')}
                </button>
              )}
            </div>
            {open?.id === d.clientId && (
              <div className="item-full">
                {open.mode === 'money' ? <ClientMoney me={me} clientId={d.clientId} /> : <ReminderBox clientId={d.clientId} onClose={() => setOpen(null)} />}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
