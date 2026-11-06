import type { ClientCard, DuplicateMatch, ManagerRef } from '@mars/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, api } from '../../api';
import { Icon } from '../../icons';
import { ErrorNote, Field } from '../../ui';

/** Подсказка о дубле (№88): свой клиент — «Открыть», чужой — «Запросить у главного менеджера». */
export function DuplicateNote({ m, fields, onOpen }: { m: DuplicateMatch; fields: DuplicateMatch['field'][]; onOpen: (id: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const req = useMutation({
    mutationFn: () => api.requestClientAccess(m.clientId),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['clientsSummary'] }),
  });
  const text = m.canOpen
    ? m.status === 'pending'
      ? t('clients.dup.pending', { name: m.name })
      : t('clients.dup.own', { name: m.name })
    : t('clients.dup.foreign', {
        name: m.name,
        manager: m.managerName ? t('clients.dup.foreignManager', { name: m.managerName }) : '',
      });
  return (
    <div className="dup" role="alert">
      <p>
        <Icon name="alert" />
        <span>
          <b>{t('clients.dup.title', { fields: fields.map((f) => t(`clients.dup.fields.${f}`)).join(', ') })}.</b> {text}
        </span>
      </p>
      {m.canOpen ? (
        <button type="button" className="btn sm" onClick={() => onOpen(m.clientId)}>
          {t('clients.dup.open')}
        </button>
      ) : m.status === 'active' ? (
        req.isSuccess || m.requestPending ? (
          <p className="ok-note">{t('clients.dup.requested')}</p>
        ) : (
          <button type="button" className="btn sm" disabled={req.isPending} onClick={() => req.mutate()}>
            {t('clients.dup.request')}
          </button>
        )
      ) : null}
      <ErrorNote error={req.error} />
    </div>
  );
}

/**
 * Совпало только имя (К3-3): возможно, это однофамилец. Сотрудник проверяет
 * и явно подтверждает «Это другой клиент» — подтверждение попадает в журнал.
 */
function NameMatchNote({
  matches,
  accepted,
  onAccept,
  onOpen,
}: {
  matches: DuplicateMatch[];
  accepted: boolean;
  onAccept: (v: boolean) => void;
  onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="dup" role="alert">
      <p>
        <Icon name="alert" />
        <span>
          <b>{t('clients.dup.nameTitle')}.</b> {t('clients.dup.nameLead')}
        </span>
      </p>
      <ul className="dup-list">
        {matches.map((m) => (
          <li key={m.clientId}>
            {m.canOpen ? (
              <button type="button" className="btn quiet sm" onClick={() => onOpen(m.clientId)}>
                {m.name}
              </button>
            ) : (
              <span>{m.name}</span>
            )}
            {m.managerName && <span className="cl">· {m.managerName}</span>}
          </li>
        ))}
      </ul>
      <label className="check">
        <input type="checkbox" checked={accepted} onChange={(e) => onAccept(e.target.checked)} />
        <span>{t('clients.dup.notSame')}</span>
      </label>
    </div>
  );
}

/** Одно предупреждение на клиента, даже если совпали и телефон, и ИНН. */
function groupDups(dups: DuplicateMatch[]) {
  const by = new Map<string, { m: DuplicateMatch; fields: DuplicateMatch['field'][] }>();
  for (const d of dups) {
    const g = by.get(d.clientId);
    if (g) g.fields.push(d.field);
    else by.set(d.clientId, { m: d, fields: [d.field] });
  }
  return [...by.values()];
}

/**
 * Новый клиент или изменение данных. Минимальная карточка (В-27): обязательны только
 * название и телефон; ИНН и адрес — по желанию. Дубли проверяются при выходе из поля.
 */
export function ClientForm({
  manage,
  managers,
  card,
  onCancel,
  onSaved,
  onOpen,
}: {
  manage: boolean;
  managers: ManagerRef[];
  card?: ClientCard;
  onCancel: () => void;
  onSaved: (id: string, status?: 'pending' | 'active') => void;
  onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [name, setName] = useState(card?.name ?? '');
  const [phone, setPhone] = useState(card ? `+${card.phone}` : '');
  const [inn, setInn] = useState(card?.inn ?? '');
  const [address, setAddress] = useState(card?.address ?? '');
  const [managerId, setManagerId] = useState('');
  const [dups, setDups] = useState<DuplicateMatch[]>([]);
  const [acceptName, setAcceptName] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);

  const check = async () => {
    if (name.trim().length < 2 && phone.replace(/\D/g, '').length < 9 && !inn) return;
    try {
      setDups(
        await api.checkDuplicates({
          name: name.trim() || undefined,
          phone: phone.replace(/\D/g, '').length >= 9 ? phone : undefined,
          inn: inn.trim() || undefined,
          excludeId: card?.id,
        }),
      );
    } catch {
      /* проверка при сохранении всё равно будет */
    }
  };

  const save = useMutation({
    mutationFn: async () => {
      const fields = { name, phone, inn: inn.trim() || null, address: address.trim() || null };
      if (card) {
        await api.updateClient(card.id, { ...fields, version: card.version, acceptNameMatch: acceptName });
        return { id: card.id };
      }
      return api.createClient({ ...fields, managerId: manage ? managerId : undefined, acceptNameMatch: acceptName });
    },
    onSuccess: async (res) => {
      await qc.invalidateQueries({ queryKey: ['clients'] });
      await qc.invalidateQueries({ queryKey: ['clientsSummary'] });
      if (card) await qc.invalidateQueries({ queryKey: ['client', card.id] });
      onSaved(res.id, 'status' in res ? res.status : undefined);
    },
    onError: (err) => {
      if (err instanceof ApiError && (err.code === 'DUPLICATE' || err.code === 'NAME_MATCH')) setDups(err.body.duplicates ?? []);
      if (err instanceof ApiError && err.code === 'CONFLICT' && card) void qc.invalidateQueries({ queryKey: ['client', card.id] });
    },
  });

  const err = save.error instanceof ApiError ? save.error : null;
  const blocking = dups.filter((d) => d.blocking);
  // При правке совпадение имени важно, только если имя меняют.
  const nameOnly = dups.filter((d) => !d.blocking && (!card || name.trim() !== card.name));
  const fieldErr = (f: string) =>
    err?.code === 'VALIDATION' && err.body.fields?.[f] ? t('errors.field') : null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };
  const title = card ? t('clients.form.editTitle') : manage ? t('clients.form.newTitle') : t('clients.form.requestTitle');

  return (
    <section className="panel" aria-labelledby="cf-title">
      <div className="ph">
        <h2 id="cf-title">{title}</h2>
      </div>
      <form className="pb form" onSubmit={submit} noValidate>
        {!card && !manage && <p className="muted">{t('clients.form.requestLead')}</p>}
        <Field label={t('clients.form.name')} error={fieldErr('name')}>
          {(id, d) => (
            <div className="inp">
              <input ref={first} id={id} aria-describedby={d} autoComplete="off" value={name} onChange={(e) => { setName(e.target.value); setDups([]); setAcceptName(false); }} onBlur={() => void check()} />
            </div>
          )}
        </Field>
        <Field label={t('clients.form.phone')} hint={t('clients.form.phoneHint')} error={fieldErr('phone')}>
          {(id, d) => (
            <div className="inp">
              <input
                id={id}
                aria-describedby={d}
                type="tel"
                inputMode="tel"
                autoComplete="off"
                value={phone}
                onChange={(e) => { setPhone(e.target.value); setDups([]); }}
                onBlur={() => void check()}
              />
            </div>
          )}
        </Field>
        {groupDups(blocking).map(({ m, fields }) => (
          <DuplicateNote key={m.clientId} m={m} fields={fields} onOpen={onOpen} />
        ))}
        {nameOnly.length > 0 && blocking.length === 0 && (
          <NameMatchNote matches={nameOnly} accepted={acceptName} onAccept={setAcceptName} onOpen={onOpen} />
        )}
        <Field
          label={
            <>
              {t('clients.form.inn')} <span className="opt">— {t('clients.form.optional')}</span>
            </>
          }
          hint={t('clients.form.innHint')}
          error={fieldErr('inn')}
        >
          {(id, d) => (
            <div className="inp">
              <input id={id} aria-describedby={d} inputMode="numeric" autoComplete="off" value={inn} onChange={(e) => { setInn(e.target.value); setDups([]); }} onBlur={() => void check()} />
            </div>
          )}
        </Field>
        <Field
          label={
            <>
              {t('clients.form.address')} <span className="opt">— {t('clients.form.optional')}</span>
            </>
          }
        >
          {(id) => (
            <div className="inp">
              <input id={id} autoComplete="off" value={address} onChange={(e) => setAddress(e.target.value)} />
            </div>
          )}
        </Field>
        {manage && !card && (
          <Field label={t('clients.form.manager')}>
            {(id) => (
              <div className="inp">
                <select id={id} value={managerId} onChange={(e) => setManagerId(e.target.value)}>
                  <option value="">{t('clients.form.pickManager')}</option>
                  {managers.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.fullName}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </Field>
        )}
        {err && err.code !== 'DUPLICATE' && err.code !== 'NAME_MATCH' && err.code !== 'VALIDATION' && <ErrorNote error={err} />}
        {save.error && !(save.error instanceof ApiError) && <ErrorNote error={save.error} />}
        <div className="row-btns">
          <button
            type="submit"
            className="btn primary"
            disabled={save.isPending || blocking.length > 0 || (nameOnly.length > 0 && !acceptName) || name.trim().length < 2 || phone.replace(/\D/g, '').length < 9 || (manage && !card && !managerId)}
          >
            {card ? t('clients.form.save') : manage ? t('clients.form.create') : t('clients.form.sendRequest')}
          </button>
          <button type="button" className="btn" onClick={onCancel}>
            {t('common.cancel')}
          </button>
        </div>
      </form>
    </section>
  );
}
