import {
  ASSIGNABLE_ROLES,
  canManageStaffMember,
  type Locale,
  type Me,
  type Role,
  type StaffMember,
} from '@mars/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, api } from '../api';
import { formatDateTime } from '../i18n';
import { Icon } from '../icons';
import { ErrorNote, Field, PasswordInput } from '../ui';

type Filter = 'all' | 'active' | 'blocked';
type Panel =
  | { kind: 'none' }
  | { kind: 'view'; id: string }
  | { kind: 'edit'; id: string }
  | { kind: 'create' }
  | { kind: 'temp'; id: string; name: string; login: string; password: string };

function StatusBadge({ m }: { m: StaffMember }) {
  const { t } = useTranslation();
  const blocked = m.status === 'blocked';
  return (
    <span className={`badge ${blocked ? 'bad' : 'ok'}`}>
      <i aria-hidden="true" />
      {blocked ? t('staff.statusBlocked') : t('staff.statusActive')}
    </span>
  );
}

/** Ошибка поля из ответа сервера (VALIDATION / LOGIN_TAKEN). */
function fieldError(err: unknown, field: string, text: string): string | null {
  return err instanceof ApiError && err.body.fields?.[field] ? text : null;
}

/** Временный пароль — показывается один раз, крупно, с кнопкой «Скопировать». */
function TempPassword({ p, onDone }: { p: Extract<Panel, { kind: 'temp' }>; onDone: () => void }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(p.password);
      setCopied(true);
    } catch {
      /* буфер недоступен — пароль виден на экране */
    }
  };
  return (
    <section className="panel" aria-labelledby="tp-title">
      <div className="ph">
        <h2 id="tp-title">{t('staff.tempTitle')}</h2>
      </div>
      <div className="pb stack-sm">
        <p className="muted">{t('staff.tempFor', { name: p.name, login: p.login })}</p>
        <div className="temp-pw">
          <output aria-live="polite">{p.password}</output>
          <button type="button" className="btn sm" onClick={() => void copy()}>
            <Icon name={copied ? 'check' : 'copy'} />
            {copied ? t('common.copied') : t('common.copy')}
          </button>
        </div>
        <p className="hint">{t('staff.tempLead')}</p>
        <div className="row-btns">
          <button type="button" className="btn primary" onClick={onDone}>
            {t('staff.done')}
          </button>
        </div>
      </div>
    </section>
  );
}

function RoleSelect({ id, value, onChange }: { id: string; value: Role; onChange: (r: Role) => void }) {
  const { t } = useTranslation();
  return (
    <div className="inp">
      <select id={id} value={value} onChange={(e) => onChange(e.target.value as Role)}>
        {ASSIGNABLE_ROLES.map((r) => (
          <option key={r} value={r}>
            {t(`roles.${r}`)}
          </option>
        ))}
      </select>
    </div>
  );
}

/** Форма нового сотрудника или изменения данных. Подтверждается паролем того, кто меняет (№149). */
function StaffForm({
  me,
  member,
  onCancel,
  onSaved,
}: {
  me: Me;
  member?: StaffMember;
  onCancel: () => void;
  onSaved: (res: { member: StaffMember; temporaryPassword?: string }) => void;
}) {
  const { t } = useTranslation();
  const [fullName, setFullName] = useState(member?.fullName ?? '');
  const [login, setLogin] = useState('');
  const [phone, setPhone] = useState(member?.phone ?? '');
  const [role, setRole] = useState<Role>(member?.role ?? 'manager');
  const [staffAdmin, setStaffAdmin] = useState(member?.staffAdmin ?? false);
  const [locale, setLocale] = useState<Locale>('ru');
  const [confirm, setConfirm] = useState('');
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);

  const save = useMutation({
    mutationFn: async () => {
      const admin = role === 'chief_manager' ? staffAdmin : false;
      if (member) {
        const updated = await api.updateStaff(member.id, {
          fullName,
          phone: phone.trim() || null,
          role,
          ...(me.role === 'owner' ? { staffAdmin: admin } : {}),
          confirmPassword: confirm,
        });
        return { member: updated };
      }
      return api.createStaff({
        login,
        fullName,
        phone: phone.trim() || null,
        role,
        staffAdmin: me.role === 'owner' ? admin : false,
        locale,
        confirmPassword: confirm,
      });
    },
    onSuccess: onSaved,
    onError: () => setConfirm(''),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };
  const err = save.error;

  return (
    <section className="panel" aria-labelledby="sf-title">
      <div className="ph">
        <h2 id="sf-title">{member ? t('staff.editTitle') : t('staff.newTitle')}</h2>
      </div>
      <form className="pb form" onSubmit={submit} noValidate>
        <Field label={t('staff.fullName')} error={fieldError(err, 'fullName', t('errors.field'))}>
          {(id, d) => (
            <div className="inp">
              <input ref={first} id={id} aria-describedby={d} autoComplete="off" value={fullName} onChange={(e) => setFullName(e.target.value)} />
            </div>
          )}
        </Field>
        {!member && (
          <Field
            label={t('staff.login')}
            hint={t('staff.loginHint')}
            error={
              err instanceof ApiError && err.code === 'LOGIN_TAKEN'
                ? t('errors.LOGIN_TAKEN')
                : fieldError(err, 'login', t('errors.field'))
            }
          >
            {(id, d) => (
              <div className="inp">
                <input
                  id={id}
                  aria-describedby={d}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={login}
                  onChange={(e) => setLogin(e.target.value.toLowerCase())}
                />
              </div>
            )}
          </Field>
        )}
        <Field
          label={
            <>
              {t('staff.phone')} <span className="opt">— {t('staff.phoneOptional')}</span>
            </>
          }
          error={fieldError(err, 'phone', t('errors.field'))}
        >
          {(id, d) => (
            <div className="inp">
              <input id={id} aria-describedby={d} type="tel" inputMode="tel" autoComplete="off" value={phone} onChange={(e) => setPhone(e.target.value)} />
            </div>
          )}
        </Field>
        <Field label={t('staff.role')}>{(id) => <RoleSelect id={id} value={role} onChange={setRole} />}</Field>
        {role === 'chief_manager' && me.role === 'owner' && (
          <label className="check">
            <input type="checkbox" checked={staffAdmin} onChange={(e) => setStaffAdmin(e.target.checked)} />
            <span>
              {t('staff.staffAdmin')}
              <span className="hint">{t('staff.staffAdminHint')}</span>
            </span>
          </label>
        )}
        {!member && (
          <div className="fld">
            <span className="lbl" id="sf-loc">
              {t('staff.locale')}
            </span>
            <div className="seg-ctl" role="group" aria-labelledby="sf-loc">
              {(['ru', 'uz-Latn'] as const).map((code) => (
                <button key={code} type="button" lang={code} aria-pressed={locale === code} onClick={() => setLocale(code)}>
                  {code === 'ru' ? t('lang.ruFull') : t('lang.uzFull')}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="confirm-box">
          <Field label={t('staff.confirm')} hint={t('staff.confirmHint')}>
            {(id, d) => (
              <PasswordInput id={id} aria-describedby={d} autoComplete="current-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
            )}
          </Field>
        </div>
        {err instanceof ApiError && err.code !== 'LOGIN_TAKEN' && <ErrorNote error={err} />}
        {err && !(err instanceof ApiError) && <ErrorNote error={err} />}
        <div className="row-btns">
          <button type="submit" className="btn primary" disabled={save.isPending || !confirm || fullName.trim().length < 2 || (!member && !login)}>
            {member ? t('common.save') : t('staff.create')}
          </button>
          <button type="button" className="btn" onClick={onCancel}>
            {t('common.cancel')}
          </button>
        </div>
      </form>
    </section>
  );
}

type Pending = 'reset' | 'block' | 'unblock' | null;

/** Карточка сотрудника: данные и действия. Каждое действие — с подтверждением паролем. */
function StaffCard({
  me,
  m,
  onEdit,
  onTemp,
}: {
  me: Me;
  m: StaffMember;
  onEdit: () => void;
  onTemp: (password: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const [pending, setPending] = useState<Pending>(null);
  const [confirm, setConfirm] = useState('');
  const [reason, setReason] = useState('');
  const [done, setDone] = useState<string | null>(null);
  useEffect(() => {
    setPending(null);
    setDone(null);
  }, [m.id]);

  const act = useMutation({
    mutationFn: async (what: Exclude<Pending, null>) => {
      if (what === 'reset') return { what, res: await api.resetStaffPassword(m.id, confirm) };
      return { what, res: await api.setStaffBlocked(m.id, what === 'block', confirm, reason) };
    },
    onSuccess: async ({ what, res }) => {
      setPending(null);
      setConfirm('');
      setReason('');
      await qc.invalidateQueries({ queryKey: ['staff'] });
      if (what === 'reset' && 'temporaryPassword' in res) onTemp(res.temporaryPassword);
      else setDone(what === 'block' ? t('staff.blocked') : t('staff.unblocked'));
    },
    onError: () => setConfirm(''),
  });

  const manageable = canManageStaffMember(me, m);
  const leads: Record<Exclude<Pending, null>, string> = {
    reset: t('staff.resetLead'),
    block: t('staff.blockLead'),
    unblock: t('staff.unblockLead'),
  };
  const labels: Record<Exclude<Pending, null>, string> = {
    reset: t('staff.actions.reset'),
    block: t('staff.actions.block'),
    unblock: t('staff.actions.unblock'),
  };
  const rows: Array<[string, string]> = [
    [t('staff.fields.login'), m.login],
    [t('staff.fields.phone'), m.phone || '—'],
    [t('staff.fields.locale'), m.locale === 'uz-Latn' ? t('lang.uzFull') : t('lang.ruFull')],
    [t('staff.fields.lastLogin'), m.lastLoginAt ? formatDateTime(m.lastLoginAt, i18n.language) : t('common.never')],
    [t('staff.fields.created'), formatDateTime(m.createdAt, i18n.language)],
  ];

  return (
    <section className="panel" aria-labelledby="sc-title">
      <div className="pb passport">
        <h2 id="sc-title">{m.fullName}</h2>
        <div className="passport-line">
          <span className="role-name">
            {t(`roles.${m.role}`)}
            {m.staffAdmin ? ` · ${t('staff.staffAdminOn')}` : ''}
          </span>
          <StatusBadge m={m} />
          {m.mustChangePassword && m.status === 'active' && <span className="badge wait"><i aria-hidden="true" />{t('staff.mustChange')}</span>}
        </div>
      </div>
      <dl className="kv pb">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>

      {!manageable ? (
        <p className="note">{m.id === me.id ? t('staff.selfLocked') : t('staff.ownerLocked')}</p>
      ) : pending ? (
        <form
          className="pb confirm-box form"
          onSubmit={(e) => {
            e.preventDefault();
            act.mutate(pending);
          }}
          noValidate
        >
          <p className="muted">{leads[pending]}</p>
          {pending === 'block' && (
            <Field label={<>{t('staff.reason')} <span className="opt">— {t('staff.reasonOptional')}</span></>}>
              {(id) => (
                <div className="inp">
                  <input id={id} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
                </div>
              )}
            </Field>
          )}
          <Field label={t('staff.confirm')}>
            {(id) => (
              <PasswordInput id={id} autoFocus autoComplete="current-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
            )}
          </Field>
          <ErrorNote error={act.error} />
          <div className="row-btns">
            <button type="submit" className={`btn ${pending === 'block' ? 'danger' : 'primary'}`} disabled={!confirm || act.isPending}>
              {labels[pending]}
            </button>
            <button type="button" className="btn" onClick={() => setPending(null)}>
              {t('common.cancel')}
            </button>
          </div>
        </form>
      ) : (
        <div className="pb actions">
          {done && <p className="ok-note" role="status">{done}</p>}
          <div className="row-btns">
            <button type="button" className="btn" onClick={onEdit}>
              <Icon name="edit" />
              {t('staff.actions.edit')}
            </button>
            <button type="button" className="btn" onClick={() => { setDone(null); setPending('reset'); }}>
              <Icon name="key" />
              {t('staff.actions.reset')}
            </button>
            {m.status === 'active' ? (
              <button type="button" className="btn danger" onClick={() => { setDone(null); setPending('block'); }}>
                <Icon name="lock" />
                {t('staff.actions.block')}
              </button>
            ) : (
              <button type="button" className="btn" onClick={() => { setDone(null); setPending('unblock'); }}>
                <Icon name="unlock" />
                {t('staff.actions.unblock')}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

/** Раздел «Сотрудники» (экран 8 «Управление»): владелец и уполномоченный главный менеджер. */
export function StaffScreen({ me, panel, setPanel }: { me: Me; panel: Panel; setPanel: (p: Panel) => void }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const [filter, setFilter] = useState<Filter>('active');
  const list = useQuery({ queryKey: ['staff'], queryFn: ({ signal }) => api.staff(signal) });
  const side = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // На узком экране карточка стоит над списком — показываем её.
    if (panel.kind !== 'none' && window.matchMedia('(max-width: 1180px)').matches) {
      side.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  }, [panel]);

  const all = list.data ?? [];
  const rows = all.filter((m) => filter === 'all' || m.status === filter);
  const selectedId = panel.kind === 'view' || panel.kind === 'edit' || panel.kind === 'temp' ? panel.id : null;
  const selected = all.find((m) => m.id === selectedId);
  const count = (f: Filter) => all.filter((m) => f === 'all' || m.status === f).length;

  return (
    <div className="cols side staff">
      <section className="panel" aria-label={t('staff.title')}>
        <div className="filters" role="group">
          {(['active', 'blocked', 'all'] as const).map((f) => (
            <button key={f} type="button" className="chip" aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {t(`staff.filters.${f}`)} <span className="chip-n">{list.data ? count(f) : ''}</span>
            </button>
          ))}
        </div>
        {list.isPending && <p className="pb muted">{t('common.loading')}</p>}
        {list.isError && (
          <div className="pb">
            <ErrorNote error={list.error} />
          </div>
        )}
        {list.isSuccess && rows.length === 0 && <p className="pb muted">{t('staff.empty')}</p>}
        {rows.length > 0 && (
          <table className="stf">
            <thead>
              <tr>
                <th>{t('staff.cols.name')}</th>
                <th>{t('staff.cols.role')}</th>
                <th>{t('staff.cols.status')}</th>
                <th className="hide-n">{t('staff.cols.lastLogin')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((m) => (
                <tr
                  key={m.id}
                  className={`click${m.id === selectedId ? ' sel' : ''}`}
                  onClick={() => setPanel({ kind: 'view', id: m.id })}
                >
                  <td>
                    <button
                      type="button"
                      className="rowlink"
                      aria-current={m.id === selectedId ? 'true' : undefined}
                      onClick={(e) => {
                        e.stopPropagation();
                        setPanel({ kind: 'view', id: m.id });
                      }}
                    >
                      {m.fullName}
                    </button>
                    <span className="cl sub">{m.login}</span>
                  </td>
                  <td className="cl-role">
                    {t(`roles.${m.role}`)}
                  </td>
                  <td>
                    <StatusBadge m={m} />
                  </td>
                  <td className="cl hide-n">
                    {m.lastLoginAt ? formatDateTime(m.lastLoginAt, i18n.language) : t('common.never')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <div className="side-col" ref={side}>
        {panel.kind === 'create' && (
          <StaffForm
            me={me}
            onCancel={() => setPanel({ kind: 'none' })}
            onSaved={async ({ member, temporaryPassword }) => {
              await qc.invalidateQueries({ queryKey: ['staff'] });
              setFilter('active');
              setPanel({ kind: 'temp', id: member.id, name: member.fullName, login: member.login, password: temporaryPassword ?? '' });
            }}
          />
        )}
        {panel.kind === 'temp' && <TempPassword p={panel} onDone={() => setPanel({ kind: 'view', id: panel.id })} />}
        {panel.kind === 'edit' && selected && (
          <StaffForm
            key={selected.id}
            me={me}
            member={selected}
            onCancel={() => setPanel({ kind: 'view', id: selected.id })}
            onSaved={async () => {
              await qc.invalidateQueries({ queryKey: ['staff'] });
              setPanel({ kind: 'view', id: selected.id });
            }}
          />
        )}
        {panel.kind === 'view' && selected && (
          <StaffCard
            me={me}
            m={selected}
            onEdit={() => setPanel({ kind: 'edit', id: selected.id })}
            onTemp={(password) =>
              setPanel({ kind: 'temp', id: selected.id, name: selected.fullName, login: selected.login, password })
            }
          />
        )}
        {panel.kind === 'none' && (
          <section className="panel empty-side">
            <p className="pb muted">{t('staff.pickHint')}</p>
          </section>
        )}
      </div>
    </div>
  );
}

export type { Panel as StaffPanel };
