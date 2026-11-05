import type { AuditEntry } from '@mars/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { api } from '../api';
import { formatDateTime } from '../i18n';
import { ErrorNote } from '../ui';

function valueText(t: TFunction, field: string, v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  if (field === 'role') return t(`roles.${String(v)}`);
  if (field === 'status') return v === 'blocked' ? t('staff.statusBlocked') : t('staff.statusActive');
  if (field === 'locale') return v === 'uz-Latn' ? t('lang.uzFull') : t('lang.ruFull');
  if (typeof v === 'boolean') return v ? t('common.yes') : t('common.no');
  return String(v);
}

/** Подробности записи понятными словами: «Роль: Менеджер → Бухгалтер». */
function details(t: TFunction, e: AuditEntry): string[] {
  const d = (e.details ?? {}) as { old?: Record<string, unknown>; new?: Record<string, unknown>; reason?: string };
  const out: string[] = [];
  if (e.action === 'auth.login_failed' && d.reason) {
    if (d.reason === 'unknown_login' && d.new?.login) return [t('journal.unknown', { login: String(d.new.login) })];
    out.push(t(`journal.reasons.${d.reason}`, { defaultValue: d.reason }));
    return out;
  }
  if (e.action === 'staff.updated' || e.action === 'profile.locale_changed') {
    for (const [field, after] of Object.entries(d.new ?? {})) {
      const label = t(`journal.fields.${field}`, { defaultValue: field });
      out.push(`${label}: ${valueText(t, field, d.old?.[field])} → ${valueText(t, field, after)}`);
    }
  }
  if (e.action === 'staff.created' && d.new?.role) out.push(t(`roles.${String(d.new.role)}`));
  if (d.reason && e.action !== 'auth.login_failed') out.push(d.reason);
  return out;
}

/** «Кто → над кем»: «Владелец → Кассир». Если действие над собой — только имя. */
function who(actor: string | null, object: string | null): string | null {
  if (actor && object && actor !== object) return `${actor} → ${object}`;
  return actor ?? object;
}

/** Журнал действий — только владелец (ТЗ 1.1, раздел 8). Только чтение (№83). */
export function JournalScreen() {
  const { t, i18n } = useTranslation();
  const q = useInfiniteQuery({
    queryKey: ['audit'],
    queryFn: ({ pageParam, signal }) => api.audit(pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => (last.length === 50 ? last[last.length - 1]?.id : undefined),
  });
  const rows = q.data?.pages.flat() ?? [];

  return (
    <section className="panel" aria-labelledby="jr-title">
      <div className="ph">
        <h2 id="jr-title">{t('journal.title')}</h2>
      </div>
      <p className="pb lead-in">{t('journal.lead')}</p>
      {q.isPending && <p className="pb muted">{t('common.loading')}</p>}
      {q.isError && (
        <div className="pb">
          <ErrorNote error={q.error} />
        </div>
      )}
      {!q.isPending && rows.length === 0 && !q.isError && <p className="pb muted">{t('journal.empty')}</p>}
      <ol className="journal">
        {rows.map((e) => {
          const extra = details(t, e);
          const name = e.actorName ?? (e.action.startsWith('auth.') ? null : t('journal.system'));
          return (
            <li key={e.id}>
              <time dateTime={e.at}>{formatDateTime(e.at, i18n.language, true)}</time>
              <div className="jr-body">
                <span className="jr-what">{t(`journal.actions.${e.action}`, { defaultValue: e.action })}</span>
                <span className="jr-who">
                  {[who(name, e.objectName), ...extra].filter(Boolean).join(' · ')}
                </span>
              </div>
              <span className="jr-ip">{e.ip}</span>
            </li>
          );
        })}
      </ol>
      {q.hasNextPage && (
        <div className="pb more">
          <button type="button" className="btn" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
            {t('journal.more')}
          </button>
        </div>
      )}
    </section>
  );
}
