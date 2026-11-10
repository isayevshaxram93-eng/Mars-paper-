import type { Locale, Me } from '@mars/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ApiError, api } from './api';
import { setLocale } from './i18n';
import { Icon } from './icons';

/** Понятный текст ошибки на языке сотрудника. */
export function errorText(t: TFunction, err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'TOO_MANY_ATTEMPTS') {
      return t('errors.TOO_MANY_ATTEMPTS', { minutes: Math.max(1, Math.ceil((err.body.retryAfterSec ?? 60) / 60)) });
    }
    if (err.code === 'NOT_ENOUGH' && err.body.fields?.availableCount !== undefined) {
      return t('errors.NOT_ENOUGH_COUNT', { count: Number(err.body.fields.availableCount) });
    }
    if (err.code === 'NOT_ENOUGH') {
      const kg = err.body.fields?.availableKg ?? '0';
      return t('errors.NOT_ENOUGH', { kg: new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(Number(kg)) });
    }
    if (err.code === 'NOT_PAID' && err.body.fields?.orders) return t('errors.NOT_PAID_ORDERS', { orders: err.body.fields.orders });
    if (err.code === 'NOT_PAID') return t('errors.NOT_PAID', { sum: new Intl.NumberFormat('ru-RU').format(Number(err.body.fields?.notPaid ?? 0)) });
    if (err.code === 'WEAK_PASSWORD' && err.body.message) {
      const key = `errors.weak.${err.body.message}`;
      const text = t(key);
      if (text !== key) return text;
    }
    return t(`errors.${err.code}`);
  }
  return t('errors.NETWORK');
}

export function ErrorNote({ error }: { error: unknown }) {
  const { t } = useTranslation();
  if (!error) return null;
  return (
    <p className="err" role="alert">
      <Icon name="alert" />
      {errorText(t, error)}
    </p>
  );
}

/**
 * Переключатель RU / UZ. До входа язык хранится на устройстве,
 * после входа — ещё и в профиле сотрудника (К-4).
 */
export function LangSwitch({ className, me }: { className: string; me?: Me | null }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (locale: Locale) => api.setLocale(locale),
    onSuccess: (updated) => qc.setQueryData(['me'], updated),
  });
  const current = i18n.language as Locale;
  const pick = (code: Locale) => {
    void setLocale(code);
    if (me && me.locale !== code) save.mutate(code);
  };
  const options: Array<[Locale, string, string]> = [
    ['ru', t('lang.ru'), t('lang.ruFull')],
    ['uz-Latn', t('lang.uz'), t('lang.uzFull')],
  ];
  return (
    <div className={className} role="group" aria-label={t('lang.label')}>
      {options.map(([code, label, full]) => (
        <button key={code} type="button" aria-pressed={current === code} aria-label={full} lang={code} onClick={() => pick(code)}>
          {label}
        </button>
      ))}
    </div>
  );
}

export function Field({
  label,
  hint,
  error,
  children,
  id,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  children: (id: string, describedBy?: string) => ReactNode;
  id?: string;
}) {
  const auto = useId();
  const fid = id ?? auto;
  const hintId = hint ? `${fid}-hint` : undefined;
  const errId = error ? `${fid}-err` : undefined;
  const describedBy = [hintId, errId].filter(Boolean).join(' ') || undefined;
  return (
    <div className="fld">
      <label htmlFor={fid}>{label}</label>
      {children(fid, describedBy)}
      {hint && (
        <span className="hint" id={hintId}>
          {hint}
        </span>
      )}
      {error && (
        <span className="err" id={errId}>
          <Icon name="alert" />
          {error}
        </span>
      )}
    </div>
  );
}

/** Поле пароля с кнопкой «показать» — на телефоне так проще не ошибиться. */
export function PasswordInput(props: InputHTMLAttributes<HTMLInputElement>) {
  const { t } = useTranslation();
  const [shown, setShown] = useState(false);
  return (
    <div className="inp pw">
      <input {...props} type={shown ? 'text' : 'password'} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
      <button
        type="button"
        className="pw-eye"
        aria-label={shown ? t('common.hidePassword') : t('common.showPassword')}
        aria-pressed={shown}
        onClick={() => setShown((v) => !v)}
      >
        <Icon name={shown ? 'eyeoff' : 'eye'} />
      </button>
    </div>
  );
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');
}
