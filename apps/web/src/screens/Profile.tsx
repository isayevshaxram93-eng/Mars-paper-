import { canOpenScreen, type Locale, type Me, type Screen } from '@mars/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { setLocale } from '../i18n';
import { Icon } from '../icons';
import { NAV, PHONE_NAV_LIMIT } from '../Shell';
import { ErrorNote } from '../ui';
import { ChangePasswordForm } from './AuthScreens';

/** Профиль: язык (К-4), смена пароля, выход на других устройствах (№149), выход. */
export function ProfileScreen({ me, go }: { me: Me; go: (s: Screen) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const lang = useMutation({
    mutationFn: (locale: Locale) => api.setLocale(locale),
    onMutate: (locale) => setLocale(locale),
    onSuccess: (updated) => qc.setQueryData(['me'], updated),
  });
  const revoke = useMutation({ mutationFn: api.revokeOtherSessions });
  const logout = useMutation({
    mutationFn: api.logout,
    onSettled: () => {
      // Данные прошлого сотрудника убираются из памяти, экран переключается на вход.
      qc.setQueryData(['me'], null);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
    },
  });

  // На телефоне в нижней навигации до 4 разделов; остальные доступны отсюда.
  const more = NAV.filter((n) => canOpenScreen(me, n.screen)).slice(PHONE_NAV_LIMIT);

  return (
    <div className="cols">
      <div className="stack">
        {more.length > 0 && (
          <nav className="panel phone-only" aria-label={t('nav.label')}>
            <ul className="items pad">
              {more.map((n) => (
                <li key={n.screen} className="item">
                  <Icon name={n.icon} />
                  <div className="item-main">
                    <a href={'#/' + n.screen} onClick={(e) => { e.preventDefault(); go(n.screen); }}>
                      {t('nav.' + n.screen)}
                    </a>
                  </div>
                </li>
              ))}
            </ul>
          </nav>
        )}
        <section className="panel" aria-labelledby="pf-me">
          <div className="pb passport">
            <h2 id="pf-me">{me.fullName}</h2>
            <dl className="kv">
              <div>
                <dt>{t('staff.fields.login')}</dt>
                <dd>{me.login}</dd>
              </div>
              <div>
                <dt>{t('staff.fields.role')}</dt>
                <dd>{t(`roles.${me.role}`)}</dd>
              </div>
            </dl>
          </div>
        </section>

        <section className="panel" aria-labelledby="pf-lang">
          <div className="ph">
            <h2 id="pf-lang">{t('profile.languageTitle')}</h2>
          </div>
          <div className="pb stack-sm">
            <div className="seg-ctl" role="group" aria-labelledby="pf-lang">
              {(['ru', 'uz-Latn'] as const).map((code) => (
                <button
                  key={code}
                  type="button"
                  lang={code}
                  aria-pressed={me.locale === code}
                  onClick={() => me.locale !== code && lang.mutate(code)}
                >
                  {code === 'ru' ? t('lang.ruFull') : t('lang.uzFull')}
                </button>
              ))}
            </div>
            <p className="hint">{t('profile.languageLead')}</p>
            <ErrorNote error={lang.error} />
          </div>
        </section>

        <section className="panel" aria-labelledby="pf-dev">
          <div className="ph">
            <h2 id="pf-dev">{t('profile.sessionsTitle')}</h2>
          </div>
          <div className="pb stack-sm">
            <p className="hint">{t('profile.sessionsLead')}</p>
            <div className="row-btns">
              <button type="button" className="btn" disabled={revoke.isPending} onClick={() => revoke.mutate()}>
                <Icon name="devices" />
                {t('profile.revokeOthers')}
              </button>
              <button type="button" className="btn" disabled={logout.isPending} onClick={() => logout.mutate()}>
                <Icon name="logout" />
                {t('profile.logout')}
              </button>
            </div>
            {revoke.isSuccess && <p className="ok-note">{t('profile.revoked', { count: revoke.data.ended })}</p>}
            <ErrorNote error={revoke.error ?? logout.error} />
          </div>
        </section>
      </div>

      <section className="panel" aria-labelledby="pf-pw">
        <div className="ph">
          <h2 id="pf-pw">{t('profile.passwordTitle')}</h2>
        </div>
        <div className="pb">
          <ChangePasswordForm />
        </div>
      </section>
    </div>
  );
}
