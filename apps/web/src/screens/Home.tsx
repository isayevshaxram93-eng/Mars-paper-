import { hasPermission, type HealthReport, type Me, type Permission, type Screen } from '@mars/shared';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api, fetchHealth } from '../api';
import { formatDateTime } from '../i18n';
import { Icon } from '../icons';
import { OrdersAttention } from './orders/Attention';
import { DocsAttention } from './orders/DocsAttention';
import { FinanceAttention } from './payments/FinanceAttention';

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

/** Последняя резервная копия и проверка её восстановления (№40, У9-23) — владельцу. */
function BackupRow() {
  const { t, i18n } = useTranslation();
  const q = useQuery({ queryKey: ['backups'], queryFn: ({ signal }) => api.backups(signal), refetchInterval: 60_000 });
  const last = q.data?.items[0];
  if (!q.data) return null;
  const ok = last ? last.status === 'ok' && last.verifyStatus !== 'failed' : false;
  return (
    <StatusRow
      label={t('status.backup')}
      ok={last ? ok : false}
      value={last ? `${formatDateTime(last.startedAt, i18n.language)} · ${t(`mg.bk.status.${last.status}`)}${last.status === 'ok' ? ` · ${t(`mg.bk.verify.${last.verifyStatus}`)}` : ''}` : t('status.backupNone')}
    />
  );
}

/** Состояние сервера и базы — для владельца (он отвечает за копии и работу программы). */
function SystemStatus() {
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
    <section className="panel" aria-labelledby="st-title">
      <div className="ph">
        <h2 id="st-title">{t('status.title')}</h2>
        <button type="button" className="btn sm" onClick={() => void health.refetch()} disabled={health.isFetching}>
          {t('status.retry')}
        </button>
      </div>
      <div className="pb rows">
        <StatusRow label={t('status.server')} ok={serverOk} value={okText(serverOk)} />
        <StatusRow label={t('status.database')} ok={dbOk} value={okText(dbOk)} />
        {data?.database.ok && (
          <div className="srow">
            <span className="srow-label">{t('status.migrations')}</span>
            <span className="num">{data.database.migrationsApplied}</span>
          </div>
        )}
        {data && (
          <>
            <div className="srow">
              <span className="srow-label">{t('status.version')}</span>
              <span className="num">{data.version}</span>
            </div>
            <div className="srow">
              <span className="srow-label">{t('status.checked')}</span>
              <span className="num">{formatDateTime(data.time, i18n.language, true)}</span>
            </div>
          </>
        )}
        <BackupRow />
      </div>
      {dbOk === false && <p className="note">{t('status.hint')}</p>}
    </section>
  );
}

/**
 * «Требует внимания» (ТЗ 1.1, экран 2): заявки и запросы ждут руководителя,
 * менеджер видит свои заявки. Неактивные клиенты не определяются (К3-5).
 * Это ссылки на списки, а не задачи и не календарь звонков (№87, У-4).
 */
function Attention({ me, go }: { me: Me; go: (s: Screen, q?: string) => void }) {
  const { t } = useTranslation();
  const enabled = hasPermission(me, 'clients.all') || hasPermission(me, 'clients.own');
  const q = useQuery({ queryKey: ['clientsSummary'], queryFn: ({ signal }) => api.clientsSummary(signal), enabled });
  if (!enabled) return null;
  const s = q.data;
  const rows: Array<[string, number, string]> = s
    ? ([
        [t('home.toConfirm'), s.pendingToConfirm, 'f=pending'],
        [t('home.accessRequests'), s.accessRequests, ''],
        [t('home.pendingMine'), s.pendingMine, 'f=requests'],
      ] as Array<[string, number, string]>).filter(([, n]) => n > 0)
    : [];
  return (
    <section className="panel" aria-labelledby="att-title">
      <div className="ph">
        <h2 id="att-title">{t('home.attention')}</h2>
      </div>
      {q.isSuccess && rows.length === 0 && <p className="pb muted">{t('home.nothing')}</p>}
      <ul className="items pad">
        {rows.map(([label, n, query]) => (
          <li key={label} className="item">
            <span className="att-n">{n}</span>
            <div className="item-main">
              <span>{label}</span>
            </div>
            <button type="button" className="btn quiet sm" onClick={() => go('clients', query || undefined)}>
              {t('home.open')}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Что доступно сотруднику — строго по его правам (замечание приёмки №3): строка показывается, только если
 * у сотрудника есть право на это действие. Сообщений о «следующих шагах» больше нет — Этап 1 готов.
 */
export function availableFeatures(me: Me, t: (k: string, o?: Record<string, string>) => string): string[] {
  const can = (...p: Permission[]) => p.some((x) => hasPermission(me, x));
  const out: string[] = [];
  if (can('clients.all')) out.push(t('home.now.clientsAll'));
  else if (can('clients.own')) out.push(t('home.now.clientsOwn'));
  if (can('orders.all')) out.push(t('home.now.ordersAll'));
  else if (can('orders.own')) out.push(t('home.now.ordersOwn'));
  if (can('approvals.decide')) out.push(t('home.now.approvals'));
  if (can('prices.manage')) out.push(t('home.now.prices'));
  else if (can('stock.view')) out.push(t('home.now.stockView'));
  if (can('receiving.enter', 'receiving.confirm', 'issue.goods', 'stock_adjust.enter', 'stock_adjust.confirm')) out.push(t('home.now.warehouse'));
  if (can('cutting.work')) out.push(t('home.now.cutter'));
  const methods = (['cash', 'bank', 'card'] as const).filter((m) => can(`payments.${m}` as Permission)).map((m) => t(`fin.methods.${m}`).toLowerCase());
  if (methods.length) out.push(t('home.now.payments', { methods: methods.join(', ') }));
  if (can('payments.cancel')) out.push(t('home.now.paymentCancel'));
  if (can('refunds.request')) out.push(t('home.now.refundRequest'));
  if (can('refunds.approve')) out.push(t('home.now.refundApprove'));
  if (can('refunds.payout')) out.push(t('home.now.refundPayout'));
  if (can('credit.manage')) out.push(t('home.now.credit'));
  if (can('invoices.view') && !can('orders.all', 'orders.own')) out.push(t('home.now.invoices'));
  if (can('reports.all')) out.push(t('home.now.reportsAll'));
  else if (can('reports.finance')) out.push(t('home.now.reportsFinance'));
  else if (can('reports.own')) out.push(t('home.now.reportsOwn'));
  if (can('settings.manage')) out.push(t('home.now.settings'));
  if (can('staff.manage')) out.push(t('home.now.staff'));
  if (can('delegation.assign')) out.push(t('home.now.delegation'));
  if (can('journal.view')) out.push(t('home.now.journal'));
  if (can('backups.manage')) out.push(t('home.now.backups'));
  out.push(t('home.now.profile'));
  return out;
}

/** Экран 2 «Мои дела». */
export function HomeScreen({ me, go }: { me: Me; go: (s: Screen, q?: string) => void }) {
  const { t } = useTranslation();
  const now = availableFeatures(me, t);
  return (
    <>
      <section className="panel" aria-labelledby="hello">
        <div className="pb hello">
          <h2 id="hello">{t('home.hello', { name: me.fullName })}</h2>
          <p>{t('home.role', { role: t(`roles.${me.role}`) })}</p>
        </div>
      </section>
      <OrdersAttention me={me} />
      <DocsAttention me={me} go={go} />
      <FinanceAttention me={me} />
      <Attention me={me} go={go} />
      <section className="panel" aria-labelledby="now-title">
        <div className="ph">
          <h2 id="now-title">{t('home.nowTitle')}</h2>
        </div>
        <ul className="ticks">
          {now.map((line) => (
            <li key={line}>
              <Icon name="check" />
              {line}
            </li>
          ))}
        </ul>
      </section>
      {me.role === 'owner' && <SystemStatus />}
    </>
  );
}
