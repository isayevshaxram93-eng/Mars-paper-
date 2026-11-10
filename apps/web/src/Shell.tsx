import { canOpenScreen, type Me, type Screen } from '@mars/shared';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from './icons';
import { LangSwitch, initials } from './ui';

export const NAV: Array<{ screen: Screen; icon: IconName }> = [
  { screen: 'home', icon: 'home' },
  { screen: 'clients', icon: 'users' },
  { screen: 'orders', icon: 'orders' },
  { screen: 'catalog', icon: 'roll' },
  { screen: 'warehouse', icon: 'truck' },
  { screen: 'payments', icon: 'wallet' },
  { screen: 'management', icon: 'sliders' },
];

/**
 * На телефоне в нижней навигации не больше 4 пунктов (DESIGN.md). Если разделов 4 и больше,
 * внизу — первые 4 раздела (как в прототипе: Мои дела, Клиенты, Заказы, Наличие),
 * а профиль открывается значком сотрудника в верхней строке.
 */
export const PHONE_NAV_LIMIT = 4;

function parseHash(): Screen {
  const s = window.location.hash.replace(/^#\/?/, '').split('?')[0];
  return s === 'clients' || s === 'orders' || s === 'catalog' || s === 'warehouse' || s === 'payments' || s === 'management' || s === 'profile' ? s : 'home';
}

/** Текущий раздел из адреса (#/management). Недоступный раздел открывает «Мои дела». */
export function useScreen(me: Me): [Screen, (s: Screen, query?: string) => void] {
  const [screen, setScreen] = useState<Screen>(parseHash);
  useEffect(() => {
    const on = () => {
      setScreen(parseHash());
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const allowed = canOpenScreen(me, screen) ? screen : 'home';
  const go = (s: Screen, query?: string) => {
    window.location.hash = (s === 'home' ? '/' : `/${s}`) + (query ? `?${query}` : '');
  };
  return [allowed, go];
}

/**
 * Оболочка по DESIGN.md: бордовый рельс 232 px (до 1180 px — 72 px, только значки),
 * на телефоне — нижняя навигация 64 px. Каждая роль видит только свои разделы.
 */
export function Shell({
  me,
  screen,
  go,
  title,
  action,
  children,
}: {
  me: Me;
  screen: Screen;
  go: (s: Screen) => void;
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const items = NAV.filter((n) => canOpenScreen(me, n.screen));
  const phoneProfileTop = items.length >= PHONE_NAV_LIMIT;
  // Больше 4 разделов: на телефоне 3 пункта и «Ещё» со списком остальных (DESIGN.md: не больше 4 внизу).
  const overflow = phoneProfileTop && items.length > PHONE_NAV_LIMIT ? items.slice(PHONE_NAV_LIMIT - 1) : [];
  const [more, setMore] = useState(false);
  const link = (s: Screen) => ({
    href: s === 'home' ? '#/' : `#/${s}`,
    'aria-current': screen === s ? ('page' as const) : undefined,
    onClick: (e: React.MouseEvent) => {
      e.preventDefault();
      go(s);
    },
  });

  return (
    <div className="app">
      <aside className="rail">
        <div className="mark">
          <img className="logo" src="/mars-paper-logo.svg" alt="Mars Paper" width={176} height={49} />
          <img className="sign" src="/mars-paper-mark.svg" alt="Mars Paper" width={44} height={38} />
        </div>
        <nav className="nav" aria-label={t('nav.label')}>
          {items.map((n) => (
            <a key={n.screen} {...link(n.screen)} title={t(`nav.${n.screen}`)}>
              <Icon name={n.icon} />
              <span>{t(`nav.${n.screen}`)}</span>
            </a>
          ))}
        </nav>
        <div className="rail-fill" />
        <a className="me" {...link('profile')} title={t('nav.profile')}>
          <span className="ava" aria-hidden="true">
            {initials(me.fullName)}
          </span>
          <span className="who">
            {me.fullName}
            <span>{t(`roles.${me.role}`)}</span>
          </span>
        </a>
        <LangSwitch className="lang" me={me} />
      </aside>

      <main className="main">
        <header className="top">
          <img className="brand-m" src="/mars-paper-mark.svg" alt="" width={36} height={31} />
          <h1>{title}</h1>
          {action}
          <LangSwitch className="lang-m" me={me} />
          {phoneProfileTop && (
            <a className="me-m" {...link('profile')} aria-label={t('nav.profile')} title={t('nav.profile')}>
              <span className="ava" aria-hidden="true">
                {initials(me.fullName)}
              </span>
            </a>
          )}
        </header>
        <div className="content">{children}</div>
      </main>

      <nav className="bnav" aria-label={t('nav.label')}>
        {(phoneProfileTop ? items.slice(0, overflow.length ? PHONE_NAV_LIMIT - 1 : PHONE_NAV_LIMIT) : [...items, { screen: 'profile' as const, icon: 'user' as const }]).map((n) => (
          <a key={n.screen} {...link(n.screen)} onClickCapture={() => setMore(false)}>
            <Icon name={n.icon} />
            <span>{t(`nav.${n.screen}`)}</span>
          </a>
        ))}
        {overflow.length > 0 && (
          <button type="button" className="bnav-more" aria-expanded={more} aria-current={overflow.some((n) => n.screen === screen) ? 'page' : undefined} onClick={() => setMore((v) => !v)}>
            <Icon name="sliders" />
            <span>{t('nav.more')}</span>
          </button>
        )}
      </nav>
      {more && overflow.length > 0 && (
        <nav className="bnav-sheet" aria-label={t('nav.more')}>
          {overflow.map((n) => (
            <a key={n.screen} {...link(n.screen)} onClickCapture={() => setMore(false)}>
              <Icon name={n.icon} />
              <span>{t(`nav.${n.screen}`)}</span>
            </a>
          ))}
        </nav>
      )}
    </div>
  );
}
