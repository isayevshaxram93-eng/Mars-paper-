import { hasPermission, type ColType, type Me, type ReportKind, type ReportSection } from '@mars/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote } from '../../ui';
import { fmtSum, fmtWeight } from '../orders/parts';

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent' }).format(new Date());
const shift = (d: string, days: number) => new Date(Date.parse(`${d}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Какие отчёты видит сотрудник (У9-13) — так же решает сервер. */
export function reportKinds(me: Me): ReportKind[] {
  if (hasPermission(me, 'reports.all')) return ['sales', 'payments', 'debts', 'overdue', 'discounts', 'shipments', 'stock'];
  const out: ReportKind[] = [];
  if (hasPermission(me, 'reports.own')) out.push('sales', 'discounts', 'debts', 'overdue');
  if (hasPermission(me, 'reports.finance')) out.push('payments', 'debts', 'overdue');
  return [...new Set(out)];
}

const NUM: ColType[] = ['sum', 'kg', 'int'];

/** Значение ячейки так же, как в Excel и PDF: сумы целые с разрядами, вес — три знака. */
function cell(v: string | number | null | undefined, type: ColType, lang: string): string {
  if (v === null || v === undefined || v === '') return '';
  if ((type === 'date' || type === 'datetime') && Number.isNaN(Date.parse(String(v)))) return String(v);
  if (type === 'sum' || type === 'int') return fmtSum(Number(v));
  if (type === 'kg') return fmtWeight(Number(v));
  if (type === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v).split('-').reverse().join('.') : formatDateTime(String(v), lang).split(',')[0]!;
  if (type === 'datetime') return formatDateTime(String(v), lang);
  return String(v);
}

function Section({ s, onDrill }: { s: ReportSection; onDrill: (param: string, value: string, label: string) => void }) {
  const { t, i18n } = useTranslation();
  if (!s.rows.length) return null;
  const drill = s.drill;
  return (
    <section className="panel rep-sec" aria-label={s.title}>
      <div className="ph">
        <h3>{s.title}</h3>
        {drill && <span className="cl">{t('mg.rep.drillHint')}</span>}
      </div>
      <div className="tbl-scroll">
        <table className="rep-tbl">
          <thead>
            <tr>
              {s.columns.map((c) => (
                <th key={c.key} className={NUM.includes(c.type) ? 'n' : undefined} scope="col">
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {s.rows.map((r, i) => {
              const value = drill ? String(r[drill.key] ?? '') : '';
              const open = drill && value ? () => onDrill(drill.param, value, String(r[s.columns[0]!.key] ?? '')) : undefined;
              return (
                <tr key={i} className={open ? 'click' : undefined} onClick={open} tabIndex={open ? 0 : undefined} onKeyDown={open ? (e) => e.key === 'Enter' && open() : undefined}>
                  {s.columns.map((c) => (
                    <td key={c.key} className={NUM.includes(c.type) ? 'n' : undefined}>
                      {cell(r[c.key], c.type, i18n.language)}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
          {s.total && (
            <tfoot>
              <tr>
                {s.columns.map((c) => (
                  <td key={c.key} className={NUM.includes(c.type) ? 'n' : undefined}>
                    {cell(s.total![c.key], c.type, i18n.language)}
                  </td>
                ))}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </section>
  );
}

/**
 * Отчёты (У9-10…У9-13, У9-27): период, отбор по менеджеру, раскрытие до операций, выгрузка Excel и PDF —
 * те же цифры, что на экране. Каждый видит только разрешённые ему отчёты.
 */
export function ReportsTab({ me }: { me: Me }) {
  const { t, i18n } = useTranslation();
  const kinds = reportKinds(me);
  const [kind, setKind] = useState<ReportKind>(kinds[0] ?? 'sales');
  const [from, setFrom] = useState(today().slice(0, 8) + '01');
  const [to, setTo] = useState(today());
  const [managerId, setManagerId] = useState('');
  const [drills, setDrills] = useState<Array<{ param: string; value: string; label: string }>>([]);
  const atDate = kind === 'debts' || kind === 'overdue';
  const qs = useMemo(() => {
    const p = new URLSearchParams({ from: atDate ? to : from, to });
    if (managerId) p.set('managerId', managerId);
    for (const d of drills) p.set(d.param, d.value);
    return p.toString();
  }, [from, to, managerId, drills, atDate]);
  const q = useQuery({ queryKey: ['report', kind, qs, i18n.language], queryFn: ({ signal }) => api.report(kind, qs, signal), placeholderData: keepPreviousData });
  const r = q.data?.kind === kind ? q.data : undefined;
  const pick = (k: ReportKind) => {
    setKind(k);
    setDrills([]);
  };
  const preset = (days: number | 'month') => {
    const end = today();
    setTo(end);
    setFrom(days === 'month' ? end.slice(0, 8) + '01' : shift(end, -(days - 1)));
  };
  const onDrill = (param: string, value: string, label: string) => {
    if (param === 'managerId') setManagerId(value);
    else setDrills((d) => [...d.filter((x) => x.param !== param), { param, value, label }]);
  };
  const exportUrl = (format: 'xlsx' | 'pdf') => `/api/reports/${kind}?${qs}&format=${format}`;

  return (
    <div className="stack">
      <section className="panel">
        <div className="filters rep-kinds" role="group" aria-label={t('mg.tabs.reports')}>
          {kinds.map((k) => (
            <button key={k} type="button" className="chip" aria-pressed={kind === k} onClick={() => pick(k)}>
              {t(`mg.rep.kinds.${k}`)}
            </button>
          ))}
        </div>
        <div className="pb rep-bar">
          {!atDate && (
            <>
              <label className="fld">
                <span className="lbl">{t('mg.rep.from')}</span>
                <span className="inp">
                  <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
                </span>
              </label>
              <div className="seg-ctl" role="group">
                <button type="button" onClick={() => preset(1)}>
                  {t('mg.rep.today')}
                </button>
                <button type="button" onClick={() => preset(7)}>
                  {t('mg.rep.week')}
                </button>
                <button type="button" onClick={() => preset('month')}>
                  {t('mg.rep.month')}
                </button>
              </div>
            </>
          )}
          <label className="fld">
            <span className="lbl">{atDate ? t('mg.rep.onDate') : t('mg.rep.to')}</span>
            <span className="inp">
              <input type="date" value={to} min={atDate ? undefined : from} max={today()} onChange={(e) => setTo(e.target.value)} />
            </span>
          </label>
          {r && r.options.managers.length > 0 && kind !== 'payments' && kind !== 'stock' && kind !== 'shipments' && (
            <label className="fld">
              <span className="lbl">{t('mg.rep.manager')}</span>
              <span className="inp">
                <select value={managerId} onChange={(e) => setManagerId(e.target.value)}>
                  <option value="">{t('mg.rep.allManagers')}</option>
                  {r.options.managers.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </span>
            </label>
          )}
          <div className="row-btns rep-export">
            <a className="btn sm" href={exportUrl('xlsx')}>
              <Icon name="download" />
              {t('mg.rep.excel')}
            </a>
            <a className="btn sm" href={exportUrl('pdf')}>
              <Icon name="download" />
              {t('mg.rep.pdf')}
            </a>
          </div>
        </div>
        {(drills.length > 0 || managerId) && (
          <div className="pb filters">
            <span className="cl">{t('mg.rep.filter')}:</span>
            {managerId && r && (
              <button type="button" className="chip" aria-pressed="true" onClick={() => setManagerId('')}>
                {r.options.managers.find((m) => m.id === managerId)?.name ?? t('mg.rep.manager')} <Icon name="x" />
              </button>
            )}
            {drills.map((d) => (
              <button key={d.param} type="button" className="chip" aria-pressed="true" onClick={() => setDrills((x) => x.filter((y) => y.param !== d.param))}>
                {d.label} <Icon name="x" />
              </button>
            ))}
          </div>
        )}
        <p className="pb muted small">{t('mg.rep.lead')}</p>
      </section>
      <ErrorNote error={q.error} />
      {r && (
        <>
          <section className="panel">
            <div className="ph">
              <h2>
                {r.title} <span className="cl">· {r.period}</span>
              </h2>
            </div>
            <div className="pb money-tiles rep-tiles">
              {r.summary.map((s) => (
                <div key={s.label} className="tile">
                  <span className="lbl">{s.label}</span>
                  <b className="num">{cell(s.value, s.type, i18n.language)}</b>
                </div>
              ))}
            </div>
          </section>
          {r.sections.every((s) => !s.rows.length) && <p className="note info">{t('mg.rep.empty')}</p>}
          {r.sections.map((s) => (
            <Section key={s.key} s={s} onDrill={onDrill} />
          ))}
        </>
      )}
    </div>
  );
}
