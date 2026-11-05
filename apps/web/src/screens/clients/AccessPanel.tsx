import type { AccessDecision, ClientRow, GrantScope, ManagerRef } from '@mars/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { Icon } from '../../icons';
import { ErrorNote, Field } from '../../ui';

/** Запросы менеджеров на чужих клиентов (№29): разово, передать или отказать. */
export function AccessRequests({ onOpen }: { onOpen: (id: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['accessRequests'], queryFn: ({ signal }) => api.accessRequests(signal) });
  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: AccessDecision }) => api.decideAccess(id, decision),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['accessRequests'] });
      await qc.invalidateQueries({ queryKey: ['accessGrants'] });
      await qc.invalidateQueries({ queryKey: ['clientsSummary'] });
      await qc.invalidateQueries({ queryKey: ['clients'] });
    },
  });
  const rows = q.data ?? [];
  if (q.isSuccess && rows.length === 0) return null;
  return (
    <section className="panel" aria-labelledby="ar-title">
      <div className="ph">
        <h2 id="ar-title">{t('clients.accessPanel.requests')}</h2>
        {rows.length > 0 && <span className="count">{rows.length}</span>}
      </div>
      <ErrorNote error={q.error ?? decide.error} />
      <ul className="items pad">
        {rows.map((r) => (
          <li key={r.id} className="item wrap">
            <div className="item-main">
              <span>
                {t('clients.accessPanel.requestLine', { who: r.requestedBy, client: r.clientName, manager: r.managerName ?? '—' })}
              </span>
              {r.comment && <span className="cl">«{r.comment}»</span>}
            </div>
            <div className="item-full row-btns">
              <button type="button" className="btn sm" disabled={decide.isPending} onClick={() => decide.mutate({ id: r.id, decision: 'one_time' })}>
                {t('clients.accessPanel.oneTime')}
              </button>
              <button type="button" className="btn sm" disabled={decide.isPending} onClick={() => decide.mutate({ id: r.id, decision: 'transfer' })}>
                {t('clients.accessPanel.transfer')}
              </button>
              <button type="button" className="btn sm danger" disabled={decide.isPending} onClick={() => decide.mutate({ id: r.id, decision: 'refuse' })}>
                {t('clients.accessPanel.refuse')}
              </button>
              <button type="button" className="btn quiet sm" onClick={() => onOpen(r.clientId)}>
                {t('clients.dup.open')}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Доступ менеджеров к клиентам коллег (№26): вся база, клиенты коллеги, один клиент; просмотр или изменение. */
export function AccessGrants({ managers, clients }: { managers: ManagerRef[]; clients: ClientRow[] }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['accessGrants'], queryFn: ({ signal }) => api.accessGrants(signal) });
  const [adding, setAdding] = useState(false);
  const [managerId, setManagerId] = useState('');
  const [scope, setScope] = useState<GrantScope>('manager');
  const [target, setTarget] = useState('');
  const [clientId, setClientId] = useState('');
  const [canEdit, setCanEdit] = useState(false);
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['accessGrants'] });
    await qc.invalidateQueries({ queryKey: ['clients'] });
  };
  const grant = useMutation({
    mutationFn: () =>
      api.grantAccess({
        managerId,
        scope,
        targetManagerId: scope === 'manager' ? target : null,
        clientId: scope === 'client' ? clientId : null,
        canEdit,
      }),
    onSuccess: async () => {
      setAdding(false);
      setManagerId('');
      setTarget('');
      setClientId('');
      setCanEdit(false);
      await refresh();
    },
  });
  const revoke = useMutation({ mutationFn: (id: string) => api.revokeAccess(id), onSuccess: refresh });
  // Доступ выдаётся менеджерам: главный менеджер и так видит всех.
  const onlyManagers = managers.filter((m) => m.role === 'manager');
  const ready = managerId && (scope === 'all' || (scope === 'manager' && target) || (scope === 'client' && clientId));

  return (
    <section className="panel" aria-labelledby="ag-title">
      <div className="ph">
        <h2 id="ag-title">{t('clients.accessPanel.grants')}</h2>
        {!adding && (
          <button type="button" className="btn quiet sm" onClick={() => setAdding(true)}>
            <Icon name="plus" />
            {t('clients.accessPanel.add')}
          </button>
        )}
      </div>
      <div className="pb stack-sm">
        <p className="hint">{t('clients.accessPanel.grantsLead')}</p>
        {adding && (
          <form
            className="form sec-form wide"
            onSubmit={(e) => {
              e.preventDefault();
              grant.mutate();
            }}
            noValidate
          >
            <Field label={t('clients.accessPanel.manager')}>
              {(id) => (
                <div className="inp">
                  <select id={id} value={managerId} onChange={(e) => setManagerId(e.target.value)}>
                    <option value="">{t('clients.form.pickManager')}</option>
                    {onlyManagers.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.fullName}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </Field>
            <div className="fld">
              <span className="lbl" id="ag-scope">
                {t('clients.accessPanel.scope')}
              </span>
              <div className="seg-ctl" role="group" aria-labelledby="ag-scope">
                {(['all', 'manager', 'client'] as const).map((s) => (
                  <button key={s} type="button" aria-pressed={scope === s} onClick={() => setScope(s)}>
                    {t(`clients.accessPanel.scopes.${s}`)}
                  </button>
                ))}
              </div>
            </div>
            {scope === 'manager' && (
              <Field label={t('clients.accessPanel.colleague')}>
                {(id) => (
                  <div className="inp">
                    <select id={id} value={target} onChange={(e) => setTarget(e.target.value)}>
                      <option value="">{t('clients.form.pickManager')}</option>
                      {managers
                        .filter((m) => m.id !== managerId)
                        .map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.fullName}
                          </option>
                        ))}
                    </select>
                  </div>
                )}
              </Field>
            )}
            {scope === 'client' && (
              <Field label={t('clients.accessPanel.client')}>
                {(id) => (
                  <div className="inp">
                    <select id={id} value={clientId} onChange={(e) => setClientId(e.target.value)}>
                      <option value="">—</option>
                      {clients
                        .filter((c) => c.status === 'active')
                        .map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                    </select>
                  </div>
                )}
              </Field>
            )}
            <label className="check">
              <input type="checkbox" checked={canEdit} onChange={(e) => setCanEdit(e.target.checked)} />
              <span>{t('clients.accessPanel.canEdit')}</span>
            </label>
            <ErrorNote error={grant.error} />
            <div className="row-btns">
              <button type="submit" className="btn primary" disabled={!ready || grant.isPending}>
                {t('clients.accessPanel.add')}
              </button>
              <button type="button" className="btn" onClick={() => setAdding(false)}>
                {t('common.cancel')}
              </button>
            </div>
          </form>
        )}
        {q.isSuccess && q.data.length === 0 && !adding && <p className="muted small">{t('clients.accessPanel.noGrants')}</p>}
      </div>
      {q.isSuccess && q.data.length > 0 && (
        <ul className="items pad">
          {q.data.map((g) => (
            <li key={g.id} className="item">
              <div className="item-main">
                <b>{g.manager.fullName}</b>
                <span className="cl">
                  {[
                    g.scope === 'all'
                      ? t('clients.accessPanel.lineAll')
                      : g.scope === 'manager'
                        ? t('clients.accessPanel.lineManager', { name: g.targetManager?.fullName ?? '' })
                        : g.clientName,
                    g.oneTime ? t('clients.accessPanel.oneTimeTag') : g.canEdit ? t('clients.accessPanel.edit') : t('clients.accessPanel.viewOnly'),
                  ].join(' · ')}
                </span>
              </div>
              <button type="button" className="btn quiet sm danger" disabled={revoke.isPending} onClick={() => revoke.mutate(g.id)}>
                {t('clients.accessPanel.revoke')}
              </button>
            </li>
          ))}
        </ul>
      )}
      <ErrorNote error={q.error ?? revoke.error} />
    </section>
  );
}
