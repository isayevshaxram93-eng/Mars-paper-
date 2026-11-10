import { hasPermission, type Me, type Permission } from '@mars/shared';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../icons';
import { JournalScreen } from '../Journal';
import { StaffScreen, type StaffPanel } from '../Staff';
import { DebtsTab } from './DebtsTab';
import { DeputyTab } from './DeputyTab';
import { ReportsTab } from './ReportsTab';
import { SettingsTab } from './SettingsTab';

export const MG_TABS = ['reports', 'debts', 'settings', 'staff', 'journal', 'deputy', 'backups'] as const;
export type MgTab = (typeof MG_TABS)[number];

/** Какие вкладки видит сотрудник (У9-13, У9-17, У9-23; ТЗ 1.1, раздел 8). */
const NEED: Record<MgTab, Permission[]> = {
  reports: ['reports.all', 'reports.finance', 'reports.own'],
  debts: ['reports.all', 'reports.finance', 'reports.own'],
  settings: ['settings.manage'],
  staff: ['staff.manage'],
  journal: ['journal.view'],
  deputy: ['delegation.assign'],
  backups: ['backups.manage'],
};
/** Вкладки, которые уже работают; остальные появятся в следующих блоках Шага 9. */
const READY: MgTab[] = ['reports', 'debts', 'settings', 'staff', 'journal', 'deputy'];

export const mgTabs = (me: Me) => MG_TABS.filter((x) => READY.includes(x) && NEED[x].some((p) => hasPermission(me, p)));

function tabFromHash(): MgTab | null {
  const v = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('tab');
  return (MG_TABS as readonly string[]).includes(v ?? '') ? (v as MgTab) : null;
}

/** Текущая вкладка «Управления» из адреса (#/management?tab=settings). */
export function useMgTab(me: Me): [MgTab, (t: MgTab) => void] {
  const tabs = mgTabs(me);
  const [tab, setTab] = useState<MgTab | null>(tabFromHash);
  useEffect(() => {
    const on = () => setTab(tabFromHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const current = tab && tabs.includes(tab) ? tab : (tabs[0] ?? 'settings');
  return [current, (x) => (window.location.hash = `/management?tab=${x}`)];
}

/**
 * Экран 8 «Управление» (ТЗ 1.1, раздел 6; docs/18): отчёты, долги, настройки, сотрудники, журнал,
 * временный заместитель и резервные копии. Каждая роль видит только свои вкладки.
 */
export function ManagementScreen({ me, staffPanel, setStaffPanel }: { me: Me; staffPanel: StaffPanel; setStaffPanel: (p: StaffPanel) => void }) {
  const { t } = useTranslation();
  const tabs = mgTabs(me);
  const [tab, go] = useMgTab(me);
  return (
    <div className="stack mg">
      {tabs.length > 1 && (
        <nav className="tabs mg-tabs" role="tablist" aria-label={t('nav.management')}>
          {tabs.map((x) => (
            <button key={x} type="button" role="tab" aria-selected={tab === x} onClick={() => go(x)}>
              {t(`mg.tabs.${x}`)}
            </button>
          ))}
        </nav>
      )}
      {tab === 'reports' && <ReportsTab me={me} />}
      {tab === 'debts' && <DebtsTab me={me} />}
      {tab === 'settings' && <SettingsTab />}
      {tab === 'staff' && <StaffScreen me={me} panel={staffPanel} setPanel={setStaffPanel} />}
      {tab === 'journal' && <JournalScreen />}
      {tab === 'deputy' && <DeputyTab />}
      {tabs.length === 0 && (
        <p className="note info">
          <Icon name="info" />
          <span>{t('common.loading')}</span>
        </p>
      )}
    </div>
  );
}
