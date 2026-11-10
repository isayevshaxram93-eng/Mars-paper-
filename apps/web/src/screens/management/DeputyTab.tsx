import type { DelegationView } from '@mars/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote, Field } from '../../ui';

/** Значение для поля «дата и время» в местном времени. */
const local = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

const tone: Record<DelegationView['state'], string> = { planned: 'info', active: 'ok', ended: '', revoked: '' };

/** Временный заместитель заведующего складом (№22, У9-23, У9-25) — только владелец. */
export function DeputyTab() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ['delegations'], queryFn: ({ signal }) => api.delegations(signal) });
  const people = useQuery({ queryKey: ['delegations', 'candidates'], queryFn: ({ signal }) => api.delegationCandidates(signal) });
  const now = new Date();
  const [userId, setUserId] = useState('');
  const [from, setFrom] = useState(local(now));
  const [to, setTo] = useState(local(new Date(now.getTime() + 7 * 86_400_000)));
  const [note, setNote] = useState('');
  const [done, setDone] = useState(false);
  const assign = useMutation({
    mutationFn: () => api.assignDelegation({ userId, startsAt: new Date(from).toISOString(), endsAt: new Date(to).toISOString(), note: note.trim() || null }),
    onSuccess: async () => {
      setDone(true);
      setUserId('');
      setNote('');
      await qc.invalidateQueries({ queryKey: ['delegations'] });
    },
  });
  const when = (iso: string) => formatDateTime(iso, i18n.language);

  return (
    <div className="cols side">
      <section className="panel" aria-labelledby="dp-list">
        <div className="ph">
          <h2 id="dp-list">{t('mg.deputy.title')}</h2>
        </div>
        <p className="pb lead-in">{t('mg.deputy.lead')}</p>
        {list.isPending && <p className="pb muted">{t('common.loading')}</p>}
        {list.isError && (
          <div className="pb">
            <ErrorNote error={list.error} />
          </div>
        )}
        {list.data && list.data.length === 0 && <p className="pb muted">{t('mg.deputy.empty')}</p>}
        {list.data && list.data.length > 0 && (
          <ul className="items pad deputy-list">
            {list.data.map((d) => (
              <DeputyRow key={d.id} d={d} when={when} />
            ))}
          </ul>
        )}
      </section>
      <div className="side-col">
        <section className="panel" aria-labelledby="dp-new">
          <div className="ph">
            <h2 id="dp-new">{t('mg.deputy.assign')}</h2>
          </div>
          <form
            className="pb form"
            onSubmit={(e) => {
              e.preventDefault();
              setDone(false);
              assign.mutate();
            }}
          >
            <Field label={t('mg.deputy.who')}>
              {(id) => (
                <div className="inp">
                  <select id={id} required value={userId} onChange={(e) => setUserId(e.target.value)}>
                    <option value="">{t('mg.deputy.pick')}</option>
                    {(people.data ?? []).map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.fullName} · {t(`roles.${p.role}`)}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </Field>
            <div className="grid2">
              <Field label={t('mg.deputy.from')}>
                {(id) => (
                  <div className="inp">
                    <input id={id} type="datetime-local" required value={from} onChange={(e) => setFrom(e.target.value)} />
                  </div>
                )}
              </Field>
              <Field label={t('mg.deputy.to')}>
                {(id) => (
                  <div className="inp">
                    <input id={id} type="datetime-local" required value={to} min={from} onChange={(e) => setTo(e.target.value)} />
                  </div>
                )}
              </Field>
            </div>
            <Field label={t('mg.deputy.note')}>
              {(id) => (
                <div className="inp">
                  <input id={id} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
                </div>
              )}
            </Field>
            <div className="row-btns">
              <button type="submit" className="btn primary" disabled={assign.isPending || !userId}>
                <Icon name="badge" />
                {t('mg.deputy.assign')}
              </button>
              {done && (
                <span className="ok-note" role="status">
                  <Icon name="check" />
                  {t('mg.deputy.assigned')}
                </span>
              )}
            </div>
            <ErrorNote error={assign.error} />
          </form>
        </section>
      </div>
    </div>
  );
}

function DeputyRow({ d, when }: { d: DelegationView; when: (iso: string) => string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const revoke = useMutation({
    mutationFn: () => api.revokeDelegation(d.id, reason.trim()),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['delegations'] }),
  });
  const live = d.state === 'active' || d.state === 'planned';
  return (
    <li className="item">
      <div className="item-main">
        <b>
          {d.userName} · {t(`roles.${d.userRole}`)}
        </b>
        <span className="cl">
          {t('mg.deputy.period', { from: when(d.startsAt), to: when(d.endsAt) })}
          {d.note && ` · ${d.note}`}
        </span>
        <span className="cl">
          {t('mg.deputy.by', { name: d.createdBy ?? '—' })}
          {d.revokeReason && ` · ${d.revokeReason}`}
        </span>
        {open && (
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              revoke.mutate();
            }}
          >
            <Field label={t('mg.deputy.revokeReason')}>
              {(id) => (
                <div className="inp">
                  <input id={id} required minLength={3} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
                </div>
              )}
            </Field>
            <div className="row-btns">
              <button type="submit" className="btn danger sm" disabled={revoke.isPending || reason.trim().length < 3}>
                {t('mg.deputy.revoke')}
              </button>
              <button type="button" className="btn quiet sm" onClick={() => setOpen(false)}>
                {t('common.cancel')}
              </button>
            </div>
            <ErrorNote error={revoke.error} />
          </form>
        )}
      </div>
      <div className="row-btns">
        <span className={`badge ${tone[d.state]}`}>
          <i aria-hidden="true" />
          {t(`mg.deputy.state.${d.state}`)}
        </span>
        {live && !open && (
          <button type="button" className="btn quiet sm" onClick={() => setOpen(true)}>
            {t('mg.deputy.revoke')}
          </button>
        )}
      </div>
    </li>
  );
}
