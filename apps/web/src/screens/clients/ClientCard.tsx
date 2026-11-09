import { formatPhone, type ClientCard as Card, type ManagerRef, type Me } from '@mars/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote, Field } from '../../ui';
import { ClientForm } from './ClientForm';
import { ClientOrders } from '../orders/ClientOrders';
import { ClientMoney } from '../payments/ClientMoney';
import { BranchesSection, CallsSection, ContactsSection, DriversSection, Sec, useCardMutation } from './Sections';

function ManagerSelect({ id, value, onChange, managers, empty }: {
  id?: string;
  value: string;
  onChange: (v: string) => void;
  managers: ManagerRef[];
  empty: string;
}) {
  return (
    <div className="inp">
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{empty}</option>
        {managers.map((m) => (
          <option key={m.id} value={m.id}>
            {m.fullName}
          </option>
        ))}
      </select>
    </div>
  );
}

/** Решение по заявке (№28): подтвердить с назначением менеджера или отклонить с причиной. */
function Decide({ card, managers, requesterId }: { card: Card; managers: ManagerRef[]; requesterId?: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [managerId, setManagerId] = useState(requesterId && managers.some((m) => m.id === requesterId) ? requesterId : '');
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const done = async () => {
    await qc.invalidateQueries({ queryKey: ['clientsSummary'] });
  };
  const confirm = useCardMutation(card.id, () => api.confirmClient(card.id, managerId), done);
  const reject = useCardMutation(card.id, () => api.rejectClient(card.id, reason), done);
  return (
    <div className="decide">
      <p className="muted">{t('clients.decide.lead')}</p>
      {!rejecting ? (
        <>
          <Field label={t('clients.form.manager')}>
            {(id) => <ManagerSelect id={id} value={managerId} onChange={setManagerId} managers={managers} empty={t('clients.form.pickManager')} />}
          </Field>
          <div className="row-btns">
            <button type="button" className="btn primary" disabled={!managerId || confirm.isPending} onClick={() => confirm.mutate(undefined)}>
              <Icon name="check" />
              {t('clients.decide.confirm')}
            </button>
            <button type="button" className="btn danger" onClick={() => setRejecting(true)}>
              {t('clients.decide.reject')}
            </button>
          </div>
        </>
      ) : (
        <>
          <Field label={t('clients.decide.reason')}>
            {(id) => (
              <div className="inp">
                <input id={id} autoFocus maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
              </div>
            )}
          </Field>
          <div className="row-btns">
            <button type="button" className="btn danger" disabled={reason.trim().length < 2 || reject.isPending} onClick={() => reject.mutate(undefined)}>
              {t('clients.decide.reject')}
            </button>
            <button type="button" className="btn" onClick={() => setRejecting(false)}>
              {t('common.cancel')}
            </button>
          </div>
        </>
      )}
      <ErrorNote error={confirm.error ?? reject.error} />
    </div>
  );
}

/** Передача клиента другому менеджеру (№26). Только владелец и главный менеджер. */
function Transfer({ card, managers, onClose }: { card: Card; managers: ManagerRef[]; onClose: () => void }) {
  const { t } = useTranslation();
  const [to, setTo] = useState('');
  const [reason, setReason] = useState('');
  const go = useCardMutation(card.id, () => api.transferClients([card.id], to, reason), onClose);
  return (
    <form
      className="form sec-form"
      onSubmit={(e) => {
        e.preventDefault();
        go.mutate(undefined);
      }}
      noValidate
    >
      <Field label={t('clients.transfer.to')}>
        {(id) => (
          <ManagerSelect
            id={id}
            value={to}
            onChange={setTo}
            managers={managers.filter((m) => m.id !== card.manager?.id)}
            empty={t('clients.form.pickManager')}
          />
        )}
      </Field>
      <Field label={<>{t('clients.transfer.reason')} <span className="opt">— {t('clients.transfer.reasonHint')}</span></>}>
        {(id) => (
          <div className="inp">
            <input id={id} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
        )}
      </Field>
      <ErrorNote error={go.error} />
      <div className="row-btns">
        <button type="submit" className="btn primary" disabled={!to || go.isPending}>
          {t('clients.transfer.action')}
        </button>
        <button type="button" className="btn" onClick={onClose}>
          {t('common.cancel')}
        </button>
      </div>
    </form>
  );
}

/**
 * Карточка клиента: всё о клиенте на одном экране — кто ведёт, как связаться,
 * филиалы, водители, разговоры и (с шагом «Заказы») история покупок.
 */
export function ClientCardView({
  me,
  id,
  managers,
  onBack,
  onOpen,
}: {
  me: Me;
  id: string;
  managers: ManagerRef[];
  onBack: () => void;
  onOpen: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const q = useQuery({ queryKey: ['client', id], queryFn: ({ signal }) => api.client(id, signal) });
  const [mode, setMode] = useState<'view' | 'edit' | 'transfer'>('view');

  if (q.isPending) {
    return (
      <section className="panel">
        <p className="pb muted">{t('common.loading')}</p>
      </section>
    );
  }
  if (q.isError) {
    return (
      <section className="panel">
        <div className="pb stack-sm">
          <ErrorNote error={q.error} />
          <button type="button" className="btn" onClick={onBack}>
            {t('clients.back')}
          </button>
        </div>
      </section>
    );
  }
  const c = q.data;
  if (mode === 'edit') {
    return <ClientForm manage={c.canManage} managers={managers} card={c} onCancel={() => setMode('view')} onSaved={() => setMode('view')} onOpen={onOpen} />;
  }

  const workAllowed = c.canWork;

  return (
    <section className="panel client-card" aria-labelledby="cc-title">
      <div className="pass">
        <button type="button" className="btn quiet sm back" onClick={onBack}>
          <Icon name="back" />
          {t('clients.back')}
        </button>
        <h2 id="cc-title">{c.name}</h2>
        <div className="pass-line">
          {c.status !== 'active' && (
            <span className={`badge ${c.status === 'pending' ? 'wait' : 'bad'}`}>
              <i aria-hidden="true" />
              {t(`clients.status.${c.status}`)}
            </span>
          )}
          <span>
            {t('clients.card.manager')}:{' '}
            <b>{c.manager ? c.manager.fullName : t('clients.card.noManager')}</b>
            {c.manager && !c.manager.active ? ` (${t('clients.card.blocked')})` : ''}
          </span>
          {c.oneTimeAccess ? (
            <span className="muted">{t('clients.card.oneTime')}</span>
          ) : (
            !c.canEdit && !c.canManage && c.status === 'active' && <span className="muted">{t('clients.card.viewOnly')}</span>
          )}
        </div>
        <div className="row-btns">
          <a className="btn call" href={`tel:+${c.phone}`}>
            <Icon name="phone" />
            <span>{t('clients.card.call')}</span>
            <span className="call-num">{formatPhone(c.phone)}</span>
          </a>
          {c.canEdit && (
            <button type="button" className="btn" onClick={() => setMode('edit')}>
              <Icon name="edit" />
              {t('clients.card.edit')}
            </button>
          )}
          {c.canManage && c.status === 'active' && (
            <button type="button" className="btn" onClick={() => setMode(mode === 'transfer' ? 'view' : 'transfer')}>
              <Icon name="repeat" />
              {t('clients.transfer.action')}
            </button>
          )}
        </div>
        {c.status === 'rejected' && c.rejectReason && <p className="err">{t('clients.card.rejected', { reason: c.rejectReason })}</p>}
      </div>

      {c.canManage && c.status === 'pending' && (
        <Sec title={t('clients.decide.title')}>
          <Decide card={c} managers={managers} />
        </Sec>
      )}
      {mode === 'transfer' && (
        <Sec title={t('clients.transfer.title')}>
          <Transfer card={c} managers={managers} onClose={() => setMode('view')} />
        </Sec>
      )}

      <Sec title={t('clients.card.data')}>
        <dl className="kv">
          <div>
            <dt>{t('clients.card.phone')}</dt>
            <dd>{formatPhone(c.phone)}</dd>
          </div>
          {c.inn && (
            <div>
              <dt>{t('clients.card.inn')}</dt>
              <dd>{c.inn}</dd>
            </div>
          )}
          {c.address && (
            <div>
              <dt>{t('clients.card.address')}</dt>
              <dd>{c.address}</dd>
            </div>
          )}
          <div>
            <dt>{c.status === 'active' ? t('clients.card.sinceLabel') : t('staff.fields.created')}</dt>
            <dd>{formatDateTime(c.createdAt, i18n.language)}</dd>
          </div>
          {c.requestedBy && (
            <div>
              <dt>{c.status === 'active' ? t('clients.card.addedByLabel') : t('clients.cols.state')}</dt>
              <dd>{c.status === 'active' ? c.requestedBy : t('clients.card.requestedBy', { name: c.requestedBy })}</dd>
            </div>
          )}
        </dl>
      </Sec>

      <ContactsSection card={c} canWork={workAllowed && c.status !== 'rejected'} />
      <BranchesSection card={c} canEdit={(c.canEdit || c.canManage) && c.status !== 'rejected'} managers={c.canManage ? managers : []} />
      <DriversSection card={c} canWork={workAllowed && c.status !== 'rejected'} />
      {c.status === 'active' && <CallsSection card={c} canWork={workAllowed} />}

      {c.status === 'active' && (
        <Sec title={t('fin.clientTitle')}>
          <ClientMoney me={me} clientId={c.id} openOrder={(id) => (window.location.hash = `#/orders?id=${id}`)} />
        </Sec>
      )}
      {c.status === 'active' && (
        <Sec title={t('clients.orders.title')}>
          <ClientOrders me={me} clientId={c.id} canOrder={c.canOrder} />
        </Sec>
      )}

      {c.assignments.length > 0 && (
        <Sec title={t('clients.transfer.history')}>
          <ul className="items">
            {c.assignments.map((a) => (
              <li key={a.id} className="item">
                <div className="item-main">
                  <span>
                    {a.from
                      ? t('clients.transfer.historyLine', { from: a.from, to: a.to ?? t('clients.branches.sameManager') })
                      : t('clients.transfer.assigned', { name: a.to ?? t('clients.branches.sameManager') })}
                    {a.branchName ? ` · ${t('clients.transfer.branch', { name: a.branchName })}` : ''}
                  </span>
                  <span className="cl">{[formatDateTime(a.at, i18n.language), a.by, a.reason].filter(Boolean).join(' · ')}</span>
                </div>
              </li>
            ))}
          </ul>
        </Sec>
      )}
    </section>
  );
}
