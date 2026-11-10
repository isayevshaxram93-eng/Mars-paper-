import { hasPermission, type Me } from '@mars/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, api } from './api';
import { setLocale } from './i18n';
import { Icon } from './icons';
import { FirstPasswordScreen, LoginScreen } from './screens/AuthScreens';
import { HomeScreen } from './screens/Home';
import { ProfileScreen } from './screens/Profile';
import { ClientsScreen, type ClientsPanel } from './screens/clients/ClientsScreen';
import { CatalogScreen, type CatalogPanel } from './screens/catalog/CatalogScreen';
import { CutterScreen } from './screens/stock/CutterScreen';
import { WarehouseScreen, type WarehousePanel } from './screens/stock/WarehouseScreen';
import { type StaffPanel } from './screens/Staff';
import { ManagementScreen, useMgTab } from './screens/management/ManagementScreen';
import { OrdersScreen, panelFromHash, type OrdersPanel } from './screens/orders/OrdersScreen';
import { PaymentsScreen } from './screens/payments/PaymentsScreen';
import { Shell, useScreen } from './Shell';
import { errorText } from './ui';

function Workspace({ me }: { me: Me }) {
  const { t } = useTranslation();
  const [screen, go] = useScreen(me);
  const [staffPanel, setStaffPanel] = useState<StaffPanel>({ kind: 'none' });
  const [clientsPanel, setClientsPanel] = useState<ClientsPanel>({ kind: 'none' });
  const [catalogPanel, setCatalogPanel] = useState<CatalogPanel>({ kind: 'none' });
  const [warehousePanel, setWarehousePanel] = useState<WarehousePanel>({ kind: 'none' });
  const [ordersPanel, setOrdersPanel] = useState<OrdersPanel>(panelFromHash);
  // Ссылки «#/orders?id=…» из «Моих дел» и карточки клиента открывают нужный заказ.
  useEffect(() => {
    const on = () => {
      const p = panelFromHash();
      if (window.location.hash.startsWith('#/orders') && p.kind !== 'none') setOrdersPanel(p);
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const [mgTab] = useMgTab(me);
  const title = t(`nav.${screen}`);

  const action =
    screen === 'clients' ? (
      <button type="button" className="btn primary" onClick={() => setClientsPanel({ kind: 'create' })}>
        <Icon name="userplus" />
        <span className="lbl">{hasPermission(me, 'clients.all') ? t('clients.add') : t('clients.addRequest')}</span>
      </button>
    ) : screen === 'orders' && ordersPanel.kind !== 'new' && ordersPanel.kind !== 'edit' ? (
      <button type="button" className="btn primary" onClick={() => setOrdersPanel({ kind: 'new', client: null, repeat: null })}>
        <Icon name="plus" />
        <span className="lbl">{t('orders.new')}</span>
      </button>
    ) : screen === 'catalog' && hasPermission(me, 'prices.manage') ? (
      <button type="button" className="btn primary" onClick={() => setCatalogPanel({ kind: 'create' })}>
        <Icon name="plus" />
        <span className="lbl">{t('catalog.add')}</span>
      </button>
    ) : screen === 'warehouse' && hasPermission(me, 'receiving.enter') ? (
      <button type="button" className="btn primary" onClick={() => setWarehousePanel({ kind: 'newReceipt' })}>
        <Icon name="plus" />
        <span className="lbl">{t('warehouse.receipt.new')}</span>
      </button>
    ) : screen === 'management' && mgTab === 'staff' ? (
      <button type="button" className="btn primary" onClick={() => setStaffPanel({ kind: 'create' })}>
        <Icon name="userplus" />
        <span className="lbl">{t('staff.add')}</span>
      </button>
    ) : undefined;

  // Резчик работает на телефоне на своём экране из двух действий (У-2); профиль — общий.
  if (me.role === 'cutter' && screen !== 'profile') return <CutterScreen me={me} onProfile={() => go('profile')} />;

  return (
    <Shell me={me} screen={screen} go={go} title={title} action={action}>
      {screen === 'home' && <HomeScreen me={me} go={go} />}
      {screen === 'clients' && <ClientsScreen me={me} panel={clientsPanel} setPanel={setClientsPanel} />}
      {screen === 'orders' && <OrdersScreen me={me} panel={ordersPanel} setPanel={setOrdersPanel} />}
      {screen === 'catalog' && <CatalogScreen me={me} panel={catalogPanel} setPanel={setCatalogPanel} />}
      {screen === 'warehouse' && <WarehouseScreen me={me} panel={warehousePanel} setPanel={setWarehousePanel} />}
      {screen === 'payments' && <PaymentsScreen me={me} />}
      {screen === 'management' && <ManagementScreen me={me} staffPanel={staffPanel} setStaffPanel={setStaffPanel} />}
      {screen === 'profile' && <ProfileScreen me={me} go={go} />}
    </Shell>
  );
}

/**
 * Что показать: вход, смену временного пароля или рабочие разделы.
 * Если сервер ответил «сеанс завершён» на любой запрос — снова экран входа.
 */
export function App() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ['me'], queryFn: ({ signal }) => api.me(signal), staleTime: 60_000 });

  // Язык из профиля сотрудника (К-4) применяется при каждом входе и на каждом устройстве.
  useEffect(() => {
    if (me.data) void setLocale(me.data.locale);
  }, [me.data?.locale]);

  // Любой ответ 401 (сеанс истёк, сотрудника заблокировали) возвращает на экран входа.
  useEffect(() => {
    const unsub = qc.getQueryCache().subscribe((e) => {
      const err = e.query.state.error;
      if (err instanceof ApiError && err.status === 401 && e.query.queryKey[0] !== 'me') {
        qc.setQueryData(['me'], null);
      }
    });
    const unsubM = qc.getMutationCache().subscribe((e) => {
      const err = e.mutation?.state.error;
      if (err instanceof ApiError && err.status === 401) qc.setQueryData(['me'], null);
      if (err instanceof ApiError && err.code === 'PASSWORD_CHANGE_REQUIRED') void qc.invalidateQueries({ queryKey: ['me'] });
    });
    return () => {
      unsub();
      unsubM();
    };
  }, [qc]);

  if (me.isPending) return <div className="boot" aria-busy="true" />;
  if (me.isError) {
    return (
      <div className="boot">
        <p className="err" role="alert">
          <Icon name="alert" />
          {errorText(t, me.error)}
        </p>
        <button type="button" className="btn" onClick={() => void me.refetch()}>
          {t('common.retry')}
        </button>
      </div>
    );
  }
  if (!me.data) return <LoginScreen />;
  if (me.data.mustChangePassword) return <FirstPasswordScreen me={me.data} />;
  return <Workspace me={me.data} />;
}
