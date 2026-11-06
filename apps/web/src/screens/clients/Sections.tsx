import {
  CALL_RESULTS,
  CONTACT_ROLES,
  formatPhone,
  type CallResult,
  type ClientBranch,
  type ClientCard,
  type ClientContact,
  type ClientDriver,
  type ContactRole,
  type ManagerRef,
} from '@mars/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote, Field } from '../../ui';

/** После любой правки карточка и список обновляются. */
export function useCardMutation<T>(clientId: string, fn: (v: T) => Promise<unknown>, onDone?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['client', clientId] });
      await qc.invalidateQueries({ queryKey: ['clients'] });
      onDone?.();
    },
  });
}

/** Раздел карточки: заголовок, тихая кнопка «Добавить», содержимое. Без вложенных карточек. */
export function Sec({
  title,
  addLabel,
  onAdd,
  children,
}: {
  title: string;
  addLabel?: string;
  onAdd?: () => void;
  children: ReactNode;
}) {
  return (
    <section className="sec" aria-label={title}>
      <div className="sec-h">
        <h3>{title}</h3>
        {onAdd && addLabel && (
          <button type="button" className="btn quiet sm" onClick={onAdd}>
            <Icon name="plus" />
            {addLabel}
          </button>
        )}
      </div>
      {children}
    </section>
  );
}

export function Tel({ phone }: { phone: string | null }) {
  if (!phone) return null;
  return (
    <a className="tel" href={`tel:+${phone}`}>
      {formatPhone(phone)}
    </a>
  );
}

function TextInput({ label, value, onChange, hint, type = 'text', placeholder, inputMode }: {
  label: ReactNode;
  value: string;
  onChange: (v: string) => void;
  hint?: string;
  type?: string;
  placeholder?: string;
  inputMode?: 'tel' | 'text' | 'numeric';
}) {
  return (
    <Field label={label} hint={hint}>
      {(id, d) => (
        <div className="inp">
          <input id={id} aria-describedby={d} type={type} inputMode={inputMode} placeholder={placeholder} autoComplete="off" value={value} onChange={(e) => onChange(e.target.value)} />
        </div>
      )}
    </Field>
  );
}

function FormButtons({ pending, disabled, onCancel }: { pending: boolean; disabled?: boolean; onCancel: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="row-btns">
      <button type="submit" className="btn primary" disabled={pending || disabled}>
        {t('common.save')}
      </button>
      <button type="button" className="btn" onClick={onCancel}>
        {t('common.cancel')}
      </button>
    </div>
  );
}

const Opt = ({ children }: { children: ReactNode }) => {
  const { t } = useTranslation();
  return (
    <>
      {children} <span className="opt">— {t('clients.form.optional')}</span>
    </>
  );
};

// ---------- Контакты (№89) ----------

function ContactForm({ card, contact, onClose }: { card: ClientCard; contact?: ClientContact; onClose: () => void }) {
  const { t } = useTranslation();
  const [fullName, setFullName] = useState(contact?.fullName ?? '');
  const [position, setPosition] = useState(contact?.position ?? '');
  const [phone, setPhone] = useState(contact?.phone ? `+${contact.phone}` : '');
  const [roles, setRoles] = useState<ContactRole[]>(contact?.roles ?? []);
  const [branchId, setBranchId] = useState(contact?.branchId ?? '');
  const save = useCardMutation(card.id, () => {
    const body = { fullName, position: position || null, phone: phone || null, roles, branchId: branchId || null };
    return contact ? api.updateContact(card.id, contact.id, body) : api.addContact(card.id, body);
  }, onClose);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(undefined);
  };
  return (
    <form className="form sec-form" onSubmit={submit} noValidate>
      <TextInput label={t('clients.contacts.fullName')} value={fullName} onChange={setFullName} />
      <div className="grid2">
        <TextInput label={<Opt>{t('clients.contacts.position')}</Opt>} value={position} onChange={setPosition} />
        <TextInput label={<Opt>{t('clients.contacts.phone')}</Opt>} value={phone} onChange={setPhone} type="tel" inputMode="tel" />
      </div>
      <fieldset className="checks">
        <legend>{t('clients.contacts.roles')}</legend>
        {CONTACT_ROLES.map((r) => (
          <label key={r} className="check">
            <input
              type="checkbox"
              checked={roles.includes(r)}
              onChange={(e) => setRoles((cur) => (e.target.checked ? [...cur, r] : cur.filter((x) => x !== r)))}
            />
            <span>{t(`clients.contacts.role.${r}`)}</span>
          </label>
        ))}
      </fieldset>
      {card.branches.length > 0 && (
        <Field label={t('clients.contacts.branch')}>
          {(id) => (
            <div className="inp">
              <select id={id} value={branchId} onChange={(e) => setBranchId(e.target.value)}>
                <option value="">{t('clients.contacts.wholeCompany')}</option>
                {card.branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </Field>
      )}
      <ErrorNote error={save.error} />
      <FormButtons pending={save.isPending} disabled={!fullName.trim()} onCancel={onClose} />
    </form>
  );
}

export function ContactsSection({ card, canWork }: { card: ClientCard; canWork: boolean }) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const remove = useCardMutation(card.id, (id: string) => api.removeContact(card.id, id));
  const branchName = (id: string | null) => card.branches.find((b) => b.id === id)?.name;
  return (
    <Sec title={t('clients.contacts.title')} addLabel={t('clients.contacts.add')} onAdd={canWork && editing === null ? () => setEditing('new') : undefined}>
      {editing === 'new' && <ContactForm card={card} onClose={() => setEditing(null)} />}
      {card.contacts.length === 0 && editing !== 'new' && <p className="muted small">{t('clients.contacts.empty')}</p>}
      <ul className="items">
        {card.contacts.map((c) =>
          editing === c.id ? (
            <li key={c.id}>
              <ContactForm card={card} contact={c} onClose={() => setEditing(null)} />
            </li>
          ) : (
            <li key={c.id} className="item">
              <div className="item-main">
                <b>{c.fullName}</b>
                <span className="cl">
                  {[c.position, branchName(c.branchId), c.roles.length ? c.roles.map((r) => t(`clients.contacts.role.${r}`)).join(', ') : null]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                <Tel phone={c.phone} />
              </div>
              {canWork && editing === null && (
                <div className="item-acts">
                  <button type="button" className="btn quiet sm" aria-label={`${t('clients.card.edit')}: ${c.fullName}`} onClick={() => setEditing(c.id)}>
                    <Icon name="edit" />
                  </button>
                  <button type="button" className="btn quiet sm danger" aria-label={`${t('clients.contacts.remove')}: ${c.fullName}`} onClick={() => remove.mutate(c.id)}>
                    <Icon name="x" />
                  </button>
                </div>
              )}
            </li>
          ),
        )}
      </ul>
      <ErrorNote error={remove.error} />
    </Sec>
  );
}

// ---------- Филиалы (№90–91) ----------

function BranchForm({ card, branch, onClose }: { card: ClientCard; branch?: ClientBranch; onClose: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(branch?.name ?? '');
  const [address, setAddress] = useState(branch?.address ?? '');
  const save = useCardMutation(card.id, () => {
    const body = { name, address: address || null };
    return branch ? api.updateBranch(card.id, branch.id, body) : api.addBranch(card.id, body);
  }, onClose);
  return (
    <form
      className="form sec-form"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(undefined);
      }}
      noValidate
    >
      <TextInput label={t('clients.branches.name')} value={name} onChange={setName} />
      <TextInput label={<Opt>{t('clients.branches.address')}</Opt>} value={address} onChange={setAddress} />
      <ErrorNote error={save.error} />
      <FormButtons pending={save.isPending} disabled={!name.trim()} onCancel={onClose} />
    </form>
  );
}

export function BranchesSection({
  card,
  canEdit,
  managers,
}: {
  card: ClientCard;
  canEdit: boolean;
  managers: ManagerRef[];
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [closing, setClosing] = useState<string | null>(null);
  const archive = useCardMutation(card.id, (id: string) => api.archiveBranch(card.id, id), () => setClosing(null));
  const setManager = useCardMutation(card.id, ({ id, managerId }: { id: string; managerId: string | null }) =>
    api.setBranchManager(card.id, id, managerId),
  );
  return (
    <Sec title={t('clients.branches.title')} addLabel={t('clients.branches.add')} onAdd={canEdit && editing === null ? () => setEditing('new') : undefined}>
      {editing === 'new' && <BranchForm card={card} onClose={() => setEditing(null)} />}
      {card.branches.length === 0 && editing !== 'new' && <p className="muted small">{t('clients.branches.empty')}</p>}
      <ul className="items">
        {card.branches.map((b) =>
          editing === b.id ? (
            <li key={b.id}>
              <BranchForm card={card} branch={b} onClose={() => setEditing(null)} />
            </li>
          ) : (
            <li key={b.id} className="item wrap">
              <div className="item-main">
                <b>{b.name}</b>
                <span className="cl">
                  {[b.address, `${t('clients.branches.manager')}: ${b.manager?.fullName ?? t('clients.branches.sameManager')}`].filter(Boolean).join(' · ')}
                </span>
              </div>
              {canEdit && editing === null && (
                <div className="item-acts">
                  <button type="button" className="btn quiet sm" aria-label={`${t('clients.card.edit')}: ${b.name}`} onClick={() => setEditing(b.id)}>
                    <Icon name="edit" />
                  </button>
                  <button type="button" className="btn quiet sm danger" aria-label={`${t('clients.branches.close')}: ${b.name}`} onClick={() => setClosing(b.id)}>
                    <Icon name="x" />
                  </button>
                </div>
              )}
              {card.canManage && managers.length > 0 && (
                <div className="item-full inp">
                  <select
                    aria-label={`${t('clients.branches.manager')}: ${b.name}`}
                    value={b.manager?.id ?? ''}
                    onChange={(e) => setManager.mutate({ id: b.id, managerId: e.target.value || null })}
                  >
                    <option value="">{t('clients.branches.sameManager')}</option>
                    {managers.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.fullName}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {closing === b.id && (
                <div className="item-full confirm-line">
                  <p className="muted small">{t('clients.branches.closeLead')}</p>
                  <div className="row-btns">
                    <button type="button" className="btn danger sm" disabled={archive.isPending} onClick={() => archive.mutate(b.id)}>
                      {t('clients.branches.close')}
                    </button>
                    <button type="button" className="btn sm" onClick={() => setClosing(null)}>
                      {t('common.cancel')}
                    </button>
                  </div>
                </div>
              )}
            </li>
          ),
        )}
      </ul>
      <ErrorNote error={archive.error ?? setManager.error} />
    </Sec>
  );
}

// ---------- Водители (№78) ----------

function DriverForm({ card, driver, onClose }: { card: ClientCard; driver?: ClientDriver; onClose: () => void }) {
  const { t } = useTranslation();
  const [fullName, setFullName] = useState(driver?.fullName ?? '');
  const [phone, setPhone] = useState(driver?.phone ? `+${driver.phone}` : '');
  const [plate, setPlate] = useState(driver?.vehiclePlate ?? '');
  const save = useCardMutation(card.id, () => {
    const body = { fullName, phone: phone || null, vehiclePlate: plate || null };
    return driver ? api.updateDriver(card.id, driver.id, body) : api.addDriver(card.id, body);
  }, onClose);
  return (
    <form
      className="form sec-form"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(undefined);
      }}
      noValidate
    >
      <TextInput label={t('clients.drivers.fullName')} value={fullName} onChange={setFullName} />
      <div className="grid2">
        <TextInput label={<Opt>{t('clients.drivers.phone')}</Opt>} value={phone} onChange={setPhone} type="tel" inputMode="tel" />
        <TextInput label={<Opt>{t('clients.drivers.plate')}</Opt>} value={plate} onChange={setPlate} placeholder={t('clients.drivers.platePh')} />
      </div>
      <ErrorNote error={save.error} />
      <FormButtons pending={save.isPending} disabled={!fullName.trim()} onCancel={onClose} />
    </form>
  );
}

export function DriversSection({ card, canWork }: { card: ClientCard; canWork: boolean }) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const remove = useCardMutation(card.id, (id: string) => api.removeDriver(card.id, id));
  return (
    <Sec title={t('clients.drivers.title')} addLabel={t('clients.drivers.add')} onAdd={canWork && editing === null ? () => setEditing('new') : undefined}>
      {editing === 'new' && <DriverForm card={card} onClose={() => setEditing(null)} />}
      {card.drivers.length === 0 && editing !== 'new' && <p className="muted small">{t('clients.drivers.empty')}</p>}
      <ul className="items">
        {card.drivers.map((d) =>
          editing === d.id ? (
            <li key={d.id}>
              <DriverForm card={card} driver={d} onClose={() => setEditing(null)} />
            </li>
          ) : (
            <li key={d.id} className="item">
              <div className="item-main">
                <b>{d.fullName}</b>
                {d.vehiclePlate && <span className="plate">{d.vehiclePlate}</span>}
                <Tel phone={d.phone} />
              </div>
              {canWork && editing === null && (
                <div className="item-acts">
                  <button type="button" className="btn quiet sm" aria-label={`${t('clients.card.edit')}: ${d.fullName}`} onClick={() => setEditing(d.id)}>
                    <Icon name="edit" />
                  </button>
                  <button type="button" className="btn quiet sm danger" aria-label={`${t('clients.drivers.remove')}: ${d.fullName}`} onClick={() => remove.mutate(d.id)}>
                    <Icon name="x" />
                  </button>
                </div>
              )}
            </li>
          ),
        )}
      </ul>
      <ErrorNote error={remove.error} />
    </Sec>
  );
}

// ---------- История разговоров (К3-4, П-18) ----------

function today(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent' }).format(new Date());
}

export function formatDate(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}.${m}.${y}`;
}

function CallForm({ card, onClose }: { card: ClientCard; onClose: () => void }) {
  const { t } = useTranslation();
  const [result, setResult] = useState<CallResult | ''>('');
  const [comment, setComment] = useState('');
  const [next, setNext] = useState('');
  const save = useCardMutation(card.id, () =>
    api.logCall(card.id, { result: result as CallResult, comment: comment || null, nextContactDate: next || null }),
  onClose);
  return (
    <form
      className="form sec-form"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(undefined);
      }}
      noValidate
    >
      <fieldset className="checks">
        <legend>{t('clients.calls.result')}</legend>
        {CALL_RESULTS.map((r) => (
          <label key={r} className="check">
            <input type="radio" name="call-result" checked={result === r} onChange={() => setResult(r)} />
            <span>{t(`clients.calls.results.${r}`)}</span>
          </label>
        ))}
      </fieldset>
      <Field label={result === 'other' ? t('clients.calls.commentOther') : <Opt>{t('clients.calls.comment')}</Opt>}>
        {(id) => (
          <div className="inp">
            <input id={id} maxLength={500} autoComplete="off" value={comment} onChange={(e) => setComment(e.target.value)} />
          </div>
        )}
      </Field>
      <Field label={t('clients.calls.next')} hint={t('clients.calls.nextHint')}>
        {(id, d) => (
          <div className="inp date">
            <input id={id} aria-describedby={d} type="date" min={today()} value={next} onChange={(e) => setNext(e.target.value)} />
          </div>
        )}
      </Field>
      <ErrorNote error={save.error} />
      <FormButtons pending={save.isPending} disabled={!result || (result === 'other' && !comment.trim())} onCancel={onClose} />
    </form>
  );
}

export function CallsSection({ card, canWork }: { card: ClientCard; canWork: boolean }) {
  const { t, i18n } = useTranslation();
  const [adding, setAdding] = useState(false);
  return (
    <Sec
      title={t('clients.calls.title')}
      addLabel={t('clients.calls.add')}
      onAdd={canWork && card.status === 'active' && !adding ? () => setAdding(true) : undefined}
    >
      {adding && <CallForm card={card} onClose={() => setAdding(false)} />}
      {card.calls.length === 0 && !adding && <p className="muted small">{t('clients.calls.empty')}</p>}
      <ul className="items">
        {card.calls.map((c) => (
          <li key={c.id} className="item">
            <div className="item-main">
              <b>{t(`clients.calls.results.${c.result}`)}</b>
              <span className="cl">
                {[
                  formatDateTime(c.at, i18n.language),
                  c.by,
                  c.comment,
                  c.nextContactDate ? t('clients.calls.nextOn', { date: formatDate(c.nextContactDate) }) : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </Sec>
  );
}
