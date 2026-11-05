import type { HealthReport, Locale } from '@mars/shared';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { fetchHealth } from './api';
import { setLocale } from './i18n';

function LangSwitch({ className }: { className: string }) {
  const { t, i18n } = useTranslation();
  const current = i18n.language as Locale;
  const options: Array<[Locale, string]> = [
    ['ru', t('lang.ru')],
    ['uz-Latn', t('lang.uz')],
  ];
  return (
    <div className={className} role="group" aria-label={t('lang.label')}>
      {options.map(([code, label]) => (
        <button key={code} type="button" aria-pressed={current === code} onClick={() => void setLocale(code)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function StatusRow({ label, ok, value }: { label: string; ok: boolean | null; value: string }) {
  const state = ok === null ? 'wait' : ok ? 'ok' : 'bad';
  return (
    <div className="srow">
      <span className="srow-label">{label}</span>
      <span className={`badge ${state}`}>
        <i aria-hidden="true" />
        {value}
      </span>
    </div>
  );
}

function formatTime(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale === 'uz-Latn' ? 'uz-Latn-UZ' : 'ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(iso));
}

export function App() {
  const { t, i18n } = useTranslation();
  const health = useQuery<HealthReport>({
    queryKey: ['health'],
    queryFn: ({ signal }) => fetchHealth(signal),
    refetchInterval: 30_000,
  });

  const data = health.data;
  const serverOk = health.isPending ? null : !health.isError;
  const dbOk = health.isPending ? null : Boolean(data?.database.ok);
  const okText = (v: boolean | null) => (v === null ? t('status.loading') : v ? t('status.ok') : t('status.fail'));

  return (
    <div className="app">
      <aside className="rail">
        <div className="mark">
          <img className="logo" src="/mars-paper-logo.svg" alt="Mars Paper" width={176} height={49} />
          <img className="sign" src="/mars-paper-mark.svg" alt="Mars Paper" width={44} height={38} />
        </div>
        <div className="rail-fill" />
        <LangSwitch className="lang" />
      </aside>

      <main className="main">
        <header className="top">
          <img className="brand-m" src="/mars-paper-mark.svg" alt="" width={36} height={31} />
          <h1>{t('app.title')}</h1>
          <LangSwitch className="lang-m" />
        </header>

        <div className="content">
          <p className="lead">{t('app.lead')}</p>

          <section className="panel" aria-labelledby="st-title">
            <div className="ph">
              <h2 id="st-title">{t('status.title')}</h2>
              <button type="button" className="btn" onClick={() => void health.refetch()} disabled={health.isFetching}>
                {t('status.retry')}
              </button>
            </div>
            <div className="pb rows">
              <StatusRow label={t('status.server')} ok={serverOk} value={okText(serverOk)} />
              <StatusRow label={t('status.database')} ok={dbOk} value={okText(dbOk)} />
              {data?.database.ok && (
                <>
                  <div className="srow">
                    <span className="srow-label">PostgreSQL</span>
                    <span className="num">{data.database.serverVersion}</span>
                  </div>
                  <div className="srow">
                    <span className="srow-label">{t('status.migrations')}</span>
                    <span className="num">{data.database.migrationsApplied}</span>
                  </div>
                </>
              )}
              {data && (
                <>
                  <div className="srow">
                    <span className="srow-label">{t('status.version')}</span>
                    <span className="num">{data.version}</span>
                  </div>
                  <div className="srow">
                    <span className="srow-label">{t('status.checked')}</span>
                    <span className="num">{formatTime(data.time, i18n.language)}</span>
                  </div>
                </>
              )}
            </div>
            {dbOk === false && <p className="note">{t('status.hint')}</p>}
          </section>

          <section className="panel" aria-labelledby="nx-title">
            <div className="ph">
              <h2 id="nx-title">{t('next.title')}</h2>
            </div>
            <p className="pb body">{t('next.body')}</p>
          </section>
        </div>
      </main>
    </div>
  );
}
