import type { Me } from '@mars/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { setLocale } from '../i18n';
import { ErrorNote, Field, LangSwitch, PasswordInput } from '../ui';

/** Общая рамка экранов входа: логотип на светлом поле, одна узкая панель. */
function AuthFrame({ title, me, children }: { title: string; me?: Me | null; children: ReactNode }) {
  return (
    <div className="auth">
      <header className="auth-top">
        <img className="auth-logo" src="/mars-paper-logo.svg" alt="Mars Paper" width={176} height={49} />
        <LangSwitch className="lang-m auth-lang" me={me} />
      </header>
      <main className="auth-main">
        <section className="panel auth-panel" aria-labelledby="auth-title">
          <h1 id="auth-title">{title}</h1>
          {children}
        </section>
      </main>
    </div>
  );
}

/** Экран 1 «Вход (выбор языка)» — ТЗ 1.1, раздел 6. */
export function LoginScreen() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const mutation = useMutation({
    mutationFn: () => api.login(login, password),
    onSuccess: async (me) => {
      setPassword('');
      await setLocale(me.locale);
      qc.setQueryData(['me'], me);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!login.trim() || !password) return;
    mutation.mutate();
  };

  return (
    <AuthFrame title={t('login.title')}>
      <form className="auth-form" onSubmit={submit} noValidate>
        <Field label={t('login.login')}>
          {(id) => (
            <div className="inp">
              <input
                id={id}
                name="username"
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                required
                value={login}
                onChange={(e) => setLogin(e.target.value)}
                aria-invalid={mutation.isError || undefined}
              />
            </div>
          )}
        </Field>
        <Field label={t('login.password')}>
          {(id) => (
            <PasswordInput
              id={id}
              name="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-invalid={mutation.isError || undefined}
            />
          )}
        </Field>
        <ErrorNote error={mutation.error} />
        <button type="submit" className="btn primary wide" disabled={mutation.isPending || !login.trim() || !password}>
          {mutation.isPending ? t('login.submitting') : t('login.submit')}
        </button>
      </form>
      <p className="auth-foot">{t('login.forgot')}</p>
    </AuthFrame>
  );
}

/** Форма смены пароля — на экране первого входа и в профиле. */
export function ChangePasswordForm({ temporary, onDone }: { temporary?: boolean; onDone?: (me: Me) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [mismatch, setMismatch] = useState(false);
  const mutation = useMutation({
    mutationFn: () => api.changePassword(current, next),
    onSuccess: (me) => {
      setCurrent('');
      setNext('');
      setRepeat('');
      qc.setQueryData(['me'], me);
      onDone?.(me);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (next !== repeat) {
      setMismatch(true);
      return;
    }
    setMismatch(false);
    mutation.mutate();
  };

  return (
    <form className="auth-form" onSubmit={submit} noValidate>
      <Field label={temporary ? t('password.temporary') : t('password.current')}>
        {(id) => (
          <PasswordInput id={id} autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
        )}
      </Field>
      <Field label={t('password.new')} hint={t('password.rules')}>
        {(id, d) => (
          <PasswordInput
            id={id}
            aria-describedby={d}
            autoComplete="new-password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
          />
        )}
      </Field>
      <Field label={t('password.repeat')} error={mismatch ? t('password.mismatch') : null}>
        {(id, d) => (
          <PasswordInput
            id={id}
            aria-describedby={d}
            aria-invalid={mismatch || undefined}
            autoComplete="new-password"
            value={repeat}
            onChange={(e) => setRepeat(e.target.value)}
          />
        )}
      </Field>
      <ErrorNote error={mutation.error} />
      {mutation.isSuccess && !temporary && <p className="ok-note">{t('password.changed')}</p>}
      <button
        type="submit"
        className={`btn primary${temporary ? ' wide' : ''}`}
        disabled={mutation.isPending || !current || !next || !repeat}
      >
        {t('password.submit')}
      </button>
    </form>
  );
}

/** Первый вход с временным паролем: дальше пути нет, пока сотрудник не придумает свой. */
export function FirstPasswordScreen({ me }: { me: Me }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const logout = useMutation({ mutationFn: api.logout, onSettled: () => qc.setQueryData(['me'], null) });
  return (
    <AuthFrame title={t('firstPassword.title')} me={me}>
      <p className="auth-lead">{t('firstPassword.lead')}</p>
      <ChangePasswordForm temporary />
      <button type="button" className="btn quiet auth-out" onClick={() => logout.mutate()}>
        {t('profile.logout')}
      </button>
    </AuthFrame>
  );
}
