import { REQUIRED_REQUISITES, REQUISITE_FIELDS, invalidRequisites, missingRequisites, type AppSettingsView, type RequisiteField, type Requisites } from '@mars/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote, Field } from '../../ui';

/** Основные реквизиты (обязательные + контакты) и дополнительные (docs/23, п. 2). */
const MAIN: readonly RequisiteField[] = ['name', 'address', 'inn', 'bank', 'mfo', 'account', 'phone', 'email'];
const EXTRA: readonly RequisiteField[] = ['vatCode', 'oked', 'director', 'accountant'];
/** Цифровые поля: лишние символы и пробелы убираются при вводе; длина — по формату (docs/23, п. 3). */
const DIGITS: Partial<Record<RequisiteField, number>> = { inn: 14, mfo: 5, account: 20, vatCode: 20 };
const MAX_LEN: Partial<Record<RequisiteField, number>> = { address: 300, oked: 10, director: 120, accountant: 120, phone: 60, email: 120 };

type Draft = Pick<AppSettingsView, 'company' | 'sheetCountTolerance' | 'reminderTemplates' | 'reserveDaysDefault' | 'paymentReminderDays'>;

const draftOf = (s: AppSettingsView): Draft => ({
  company: { ...s.company },
  sheetCountTolerance: s.sheetCountTolerance,
  reminderTemplates: { ...s.reminderTemplates },
  reserveDaysDefault: s.reserveDaysDefault,
  paymentReminderDays: s.paymentReminderDays,
});

/** Настройки (У9-17): владелец и главный менеджер. Изменения — только на будущие операции. */
export function SettingsTab() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['settings'], queryFn: ({ signal }) => api.settings(signal) });
  const [d, setD] = useState<Draft | null>(null);
  const [saved, setSaved] = useState(false);
  // Ошибку формата показываем после ухода из поля или после попытки сохранить, а не на первой цифре.
  const [touched, setTouched] = useState<ReadonlySet<RequisiteField>>(new Set());
  useEffect(() => {
    if (q.data) setD(draftOf(q.data));
  }, [q.data]);
  const save = useMutation({
    mutationFn: (x: Draft) => api.saveSettings(x),
    onSuccess: (v) => {
      qc.setQueryData(['settings'], v);
      void qc.invalidateQueries({ queryKey: ['settings', 'public'] });
      setSaved(true);
    },
  });
  if (q.isPending || !d) return <section className="panel"><p className="pb muted">{t('common.loading')}</p></section>;
  if (q.isError) return <section className="panel"><div className="pb"><ErrorNote error={q.error} /></div></section>;
  const set = (patch: Partial<Draft>) => {
    setSaved(false);
    setD({ ...d, ...patch });
  };
  const setCo = (f: keyof Requisites, v: string) => set({ company: { ...d.company, [f]: v } });
  const changed = (k: string) => {
    const u = q.data.updatedAt[k];
    return u ? t('mg.settings.changed', { at: formatDateTime(u.at, i18n.language), by: u.by ?? '—' }) : undefined;
  };
  const invalid = invalidRequisites(d.company);
  const fieldError = (f: RequisiteField) => (touched.has(f) && invalid.includes(f) ? t(`mg.settings.fmt.${f}`) : null);
  const optionalEmpty = REQUISITE_FIELDS.filter((f) => !REQUIRED_REQUISITES.includes(f) && !d.company[f].trim());
  const input = (f: RequisiteField) => (
    <Field
      key={f}
      label={REQUIRED_REQUISITES.includes(f) ? `${t(`mg.settings.f.${f}`)} · ${t('mg.settings.required')}` : t(`mg.settings.f.${f}`)}
      hint={DIGITS[f] || f === 'oked' ? t(`mg.settings.fh.${f}`) : undefined}
      error={fieldError(f)}
    >
      {(id, by) => (
        <div className="inp">
          <input
            id={id}
            aria-describedby={by}
            aria-invalid={fieldError(f) ? true : undefined}
            value={d.company[f]}
            inputMode={DIGITS[f] ? 'numeric' : f === 'email' ? 'email' : undefined}
            maxLength={DIGITS[f] ?? MAX_LEN[f] ?? 200}
            onBlur={() => setTouched(new Set(touched).add(f))}
            onChange={(e) => setCo(f, DIGITS[f] ? e.target.value.replace(/\D/g, '') : e.target.value)}
          />
        </div>
      )}
    </Field>
  );

  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        // Некорректные реквизиты не сохраняются (проверяет и сервер).
        if (invalid.length) {
          setTouched(new Set(REQUISITE_FIELDS));
          return;
        }
        save.mutate(d);
      }}
    >
      <p className="note info">
        <Icon name="info" />
        <span>{t('mg.settings.lead')}</span>
      </p>
      <section className="panel" aria-labelledby="st-co">
        <div className="ph">
          <h2 id="st-co">{t('mg.settings.company')}</h2>
        </div>
        <div className="pb form">
          <p className="hint">{t('mg.settings.companyLead')}</p>
          {/* Замечание приёмки №6: понятно, чего не хватает; выдуманные реквизиты программа не подставляет. */}
          {missingRequisites(d.company).length === REQUIRED_REQUISITES.length ? (
            <p className="note warn-box" role="status">{t('mg.settings.companyEmpty')}</p>
          ) : missingRequisites(d.company).length > 0 ? (
            <p className="note warn-box" role="status">{t('mg.settings.companyMissing', { fields: missingRequisites(d.company).map((f) => t(`mg.settings.f.${f}`)).join(', ') })}</p>
          ) : (
            <p className="hint">{t('mg.settings.companyReady')}</p>
          )}
          {missingRequisites(d.company).length === 0 && optionalEmpty.length > 0 && (
            <p className="hint">{t('mg.settings.companyOptional', { fields: optionalEmpty.map((f) => t(`mg.settings.f.${f}`)).join(', ') })}</p>
          )}
          <div className="grid2">{MAIN.map(input)}</div>
          <h3 className="list-h req-extra-h">{t('mg.settings.extra')}</h3>
          <p className="hint">{t('mg.settings.extraHint')}</p>
          <div className="grid2">{EXTRA.map(input)}</div>
          {invalid.some((f) => touched.has(f)) && (
            <p className="note warn-box" role="alert">
              {t('mg.settings.formatBlocked')}
            </p>
          )}
          {changed('company') && <p className="hint">{changed('company')}</p>}
        </div>
      </section>

      <section className="panel" aria-labelledby="st-work">
        <div className="ph">
          <h2 id="st-work">{t('mg.settings.work')}</h2>
        </div>
        <div className="pb form">
          <div className="grid2">
            <Field label={t('mg.settings.tolerance')} hint={t('mg.settings.toleranceHint')}>
              {(id, by) => (
                <div className="inp">
                  <span className="pre">±</span>
                  <input id={id} aria-describedby={by} inputMode="numeric" value={String(d.sheetCountTolerance)} onChange={(e) => set({ sheetCountTolerance: Number(e.target.value.replace(/\D/g, '') || 0) })} />
                </div>
              )}
            </Field>
            <Field label={t('mg.settings.reminderDays')} hint={t('mg.settings.reminderDaysHint')}>
              {(id, by) => (
                <div className="inp">
                  <input id={id} aria-describedby={by} inputMode="numeric" value={String(d.paymentReminderDays)} onChange={(e) => set({ paymentReminderDays: Math.min(30, Number(e.target.value.replace(/\D/g, '') || 0)) })} />
                </div>
              )}
            </Field>
          </div>
          <div className="fld">
            <span className="lbl">{t('mg.settings.reserveDays')}</span>
            <div className="seg-ctl" role="group" aria-label={t('mg.settings.reserveDays')}>
              {([1, 3, 7] as const).map((n) => (
                <button key={n} type="button" aria-pressed={d.reserveDaysDefault === n} onClick={() => set({ reserveDaysDefault: n })}>
                  {t('mg.settings.days', { n })}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="panel" aria-labelledby="st-tpl">
        <div className="ph">
          <h2 id="st-tpl">{t('mg.settings.templates')}</h2>
        </div>
        <div className="pb form">
          <p className="hint">{t('mg.settings.templatesHint')}</p>
          {(['ru', 'uz'] as const).map((k) => (
            <Field key={k} label={k === 'ru' ? t('mg.settings.tplRu') : t('mg.settings.tplUz')}>
              {(id) => (
                <div className="inp area">
                  <textarea id={id} rows={3} maxLength={1000} lang={k === 'ru' ? 'ru' : 'uz-Latn'} value={d.reminderTemplates[k]} onChange={(e) => set({ reminderTemplates: { ...d.reminderTemplates, [k]: e.target.value } })} />
                </div>
              )}
            </Field>
          ))}
        </div>
      </section>

      <div className="row-btns">
        <button type="submit" className="btn primary" disabled={save.isPending}>
          {t('mg.settings.save')}
        </button>
        {saved && (
          <span className="ok-note" role="status">
            <Icon name="check" />
            {t('mg.settings.saved')}
          </span>
        )}
      </div>
      <ErrorNote error={save.error} />
    </form>
  );
}
