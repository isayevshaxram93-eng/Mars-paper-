import { parseKg, type CutterOrderLine, type CutterView, type Me } from '@mars/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../api';
import { formatDateTime } from '../../i18n';
import { Icon } from '../../icons';
import { ErrorNote, LangSwitch } from '../../ui';
import { fmtKg } from './StockTab';

const num = (n: number) => new Intl.NumberFormat('ru-RU').format(n);

/** «лист / листа / листов» — по-русски; по-узбекски слово не меняется (тексты w1, w2, w5). */
function useSheetWord() {
  const { t } = useTranslation();
  return (n: number) => {
    const d = n % 10;
    const h = n % 100;
    return t(d === 1 && h !== 11 ? 'cutter.qty.w1' : d >= 2 && d <= 4 && (h < 12 || h > 14) ? 'cutter.qty.w2' : 'cutter.qty.w5');
  };
}

/**
 * Заказ в списке резчика (замечание по Z-000006): крупно — сколько нарезать сейчас; ниже, если часть листов
 * берётся со склада готовых или уже изготовлена раньше, — из чего складывается количество заказа.
 */
function OrderLineText({ l }: { l: CutterOrderLine }) {
  const { t } = useTranslation();
  const word = useSheetWord();
  const split = l.batchSheets > 0 || l.madeBefore > 0;
  return (
    <span className="cut-order">
      <b>{l.orderNumber}</b>
      {l.urgent && <span className="badge urgent"><i aria-hidden="true" />{t('orders.urgent')}</span>}
      <span className="muted small">
        {l.clientName} · {l.sheet}
      </span>
      {l.cancelling ? (
        <span className="warn cut-cancel" role="note">
          <Icon name="alert" />
          {t('cutter.cancel.lead')}
        </span>
      ) : (
        <span className="cut-qty">{t('cutter.qty.toCut', { n: num(l.toCut), word: word(l.toCut) })}</span>
      )}
      {split && !l.cancelling && (
        <span className="cut-split muted small">
          <span>{t('cutter.qty.total', { n: num(l.sheets) })}</span>
          {l.batchSheets > 0 && <span>{t('cutter.qty.fromStock', { n: num(l.batchSheets), batches: l.batches ?? '' })}</span>}
          {l.madeBefore > 0 && <span>{t('cutter.qty.madeBefore', { n: num(l.madeBefore) })}</span>}
          <span>{t('cutter.qty.need', { n: num(l.toCut) })}</span>
        </span>
      )}
    </span>
  );
}

/**
 * Ввод остатка (У-2, №116, З6-2): вес рулона = остаток, тот же номер; 0 — рулон закрыт.
 * Расход = вес до резки − остаток; склад обновляется сразу, без подтверждения.
 */
function RemainderForm({ roll, onSaved }: { roll: CutterView['mine'][number]; onSaved: (msg: string) => void }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const [rem, setRem] = useState('');
  const r = parseKg(rem);
  const issued = parseKg(roll.weightKg)!;
  const bad = rem.trim() !== '' && (r === null || r > issued);
  const used = r !== null && !bad ? (issued - r) / 10 : null;
  const save = useMutation({
    mutationFn: () => api.returnRemainder(roll.id, rem.trim()),
    onSuccess: async (r) => {
      setRem('');
      onSaved(t('cutter.saved', { number: roll.number, used: fmtKg(r.usedKg) }));
      await qc.invalidateQueries({ queryKey: ['cutter'] });
    },
  });
  return (
    <form
      className="cut-step"
      onSubmit={(e) => {
        e.preventDefault();
        if (used !== null) save.mutate();
      }}
      noValidate
    >
      <div className="roll-card">
        <div className="lbl">{t('cutter.inWork')}</div>
        <div className="no">{roll.number}</div>
        <div className="spec">
          {roll.label} · {roll.format}
        </div>
        <div className="wt">
          <span className="muted">{t('cutter.taken', { date: formatDateTime(roll.takenAt, i18n.language) })}</span>
          <span>
            <b>{fmtKg(roll.weightKg)}</b> {t('stock.kg')}
          </span>
        </div>
        {roll.lines.length > 0 && (
          <div className="cut-for">
            <span className="lbl">{t('cutter.forOrders')}</span>
            {roll.lines.map((l) => (
              <OrderLineText key={l.lineId} l={l} />
            ))}
          </div>
        )}
      </div>
      <div className="fld big-in">
        <label htmlFor={`rem-${roll.id}`}>{t('cutter.remainder')}</label>
        <div className="inp">
          <input
            id={`rem-${roll.id}`}
            inputMode="decimal"
            autoComplete="off"
            aria-describedby={`rem-h-${roll.id}`}
            aria-invalid={bad || undefined}
            value={rem}
            onChange={(e) => setRem(e.target.value)}
          />
          <span className="u">{t('stock.kg')}</span>
        </div>
        {bad ? (
          <p className="err" id={`rem-h-${roll.id}`}>
            <Icon name="alert" />
            {t('cutter.tooMuch', { kg: fmtKg(roll.weightKg) })}
          </p>
        ) : used !== null ? (
          <p className="muted small" id={`rem-h-${roll.id}`}>
            {t('cutter.used', { kg: fmtKg(used.toFixed(1)) })}
            {r === 0 ? ` · ${t('cutter.willClose')}` : ''}
          </p>
        ) : (
          <p className="muted small" id={`rem-h-${roll.id}`}>
            {t('cutter.remainderHint')}
          </p>
        )}
      </div>
      <ErrorNote error={save.error} />
      <button type="submit" className="btn primary xl" disabled={used === null || save.isPending}>
        {t('cutter.saveRemainder')}
      </button>
    </form>
  );
}

/** Выбор свободного рулона: показаны только свободные, занятые выбрать нельзя (раздел 4.1). */
function TakeRoll({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['cutter'], queryFn: ({ signal }) => api.cutter(signal) });
  const [group, setGroup] = useState('');
  const [pick, setPick] = useState('');
  const [lines, setLines] = useState<string[]>([]);
  const groups = q.data?.groups ?? [];
  const g = groups.find((x) => `${x.productId}:${x.formatId}` === group) ?? groups[0];
  const take = useMutation({
    mutationFn: () => api.takeRoll(pick, lines.filter((id) => g?.orders.some((o) => o.lineId === id))),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['cutter'] });
      onDone();
    },
    onError: () => void qc.invalidateQueries({ queryKey: ['cutter'] }),
  });
  const picked = g?.units.find((u) => u.id === pick);
  if (q.isSuccess && groups.length === 0) {
    return (
      <div className="cut-step">
        <p className="muted">{t('cutter.noOrders')}</p>
        <button type="button" className="btn quiet xl" onClick={onDone}>
          {t('common.back')}
        </button>
      </div>
    );
  }
  return (
    <div className="cut-step">
      <div className="fld">
        <label htmlFor="cut-group">{t('cutter.which')}</label>
        <div className="inp">
          <select id="cut-group" value={g ? `${g.productId}:${g.formatId}` : ''} onChange={(e) => { setGroup(e.target.value); setPick(''); setLines([]); }}>
            {groups.map((x) => (
              <option key={`${x.productId}:${x.formatId}`} value={`${x.productId}:${x.formatId}`}>
                {x.label} · {x.format}
              </option>
            ))}
          </select>
        </div>
      </div>
      {g && (
        <fieldset className="roll-card pick-list">
          <legend className="pick-legend">{t('cutter.forWhich')}</legend>
          {g.orders.map((o) => (
            <label key={o.lineId} className="roll-pick">
              <input
                type="checkbox"
                checked={lines.includes(o.lineId)}
                onChange={(e) => setLines((ls) => (e.target.checked ? [...ls, o.lineId] : ls.filter((x) => x !== o.lineId)))}
              />
              <OrderLineText l={o} />
            </label>
          ))}
          <p className="muted small pick-note">{t('cutter.ordersNote')}</p>
        </fieldset>
      )}
      {g && (
        <fieldset className="roll-card pick-list">
          <legend className="pick-legend">{t('cutter.whichRoll')}</legend>
          {g.units.map((u) => (
            <label key={u.id} className="roll-pick">
              <input type="radio" name="roll" checked={pick === u.id} onChange={() => setPick(u.id)} />
              <span className="rp-no">
                <b>{u.number}</b>
                {u.partial && <span className="muted small"> {t('stock.partial')}</span>}
              </span>
              <b>{fmtKg(u.weightKg)}</b>
              <span className="muted">{t('stock.kg')}</span>
            </label>
          ))}
          <p className="muted small pick-note">{t('cutter.onlyFree')}</p>
        </fieldset>
      )}
      <ErrorNote error={take.error} />
      <button type="button" className="btn primary xl" disabled={!picked || !lines.length || take.isPending} onClick={() => take.mutate()}>
        {picked ? t('cutter.takeN', { number: picked.number }) : t('cutter.take')}
      </button>
      <button type="button" className="btn quiet xl" onClick={onDone}>
        {t('common.back')}
      </button>
    </div>
  );
}

/**
 * Сдать листы (Л-5, docs/17): резчик вводит количество и вес готовых листов по заказу.
 * Вес — только сверка с расчётом (±2 кг); сумму заказа считает программа по количеству.
 */
function FactForm({ line, onSaved, roll }: { line: CutterView['facts'][number]; onSaved: (msg: string) => void; roll?: CutterView['rollCuts'][number] }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [n, setN] = useState('');
  const [w, setW] = useState('');
  // Предупреждение до сохранения, если количество отличается от «нарезать» (сохранить всё равно можно:
  // допуск ±100 листов и согласование с клиентом не меняются — Л-6).
  const [confirmDiff, setConfirmDiff] = useState(false);
  // Заказ отменяется (docs/26): сдаётся фактически нарезанное, «ничего не нарезано» — 0 листов и 0 кг.
  const cancelling = line.cancelling;
  const sheets = /^\d{1,8}$/.test(n.trim()) && (Number(n) > 0 || cancelling) ? Number(n) : null;
  const kg0 = parseKg(w);
  const kg = kg0 !== null && (kg0 > 0 || (cancelling && sheets === 0)) ? kg0 : null;
  const diff = sheets !== null && line.toCut > 0 && !cancelling ? sheets - line.toCut : 0;
  const save = useMutation({
    mutationFn: () => api.reportFact(line.orderId, line.lineId, w.trim(), sheets!),
    onSuccess: async (r) => {
      setN('');
      setW('');
      setConfirmDiff(false);
      onSaved(t(`cutter.fact.result.${r.state}`, { number: line.orderNumber, diff: r.diffKg.replace('.', ',').replace('-', '−'), pct: r.percent.replace('.', ',').replace('-', '−') }));
      await qc.invalidateQueries({ queryKey: ['cutter'] });
    },
  });
  return (
    <form
      className="cut-step"
      onSubmit={(e) => {
        e.preventDefault();
        if (sheets === null || kg === null) return;
        if (diff !== 0 && !confirmDiff) {
          setConfirmDiff(true);
          return;
        }
        save.mutate();
      }}
      noValidate
    >
      <div className="roll-card">
        <div className="lbl">{roll ? t('cutter.fact.rollTitle') : t('cutter.fact.title')}</div>
        <OrderLineText l={line} />
        {roll && <p className="muted small">{t('cutter.fact.rollUnits', { units: roll.units.map((u) => `${u.number} (${fmtKg(u.weightKg)} ${t('stock.kg')})`).join(', ') })}</p>}
        {line.madeBefore > 0 && <p className="muted small">{t('cutter.fact.recut', { n: num(line.madeBefore) })}</p>}
        {line.recheck && line.previous && (
          <p className="warn">
            <Icon name="alert" />
            {t('cutter.fact.recheck', { kg: fmtKg(line.previous.kg), n: new Intl.NumberFormat('ru-RU').format(line.previous.sheets) })}
          </p>
        )}
      </div>
      <div className="grid2">
        <div className="fld big-in">
          <label htmlFor={`fn-${line.lineId}`}>
            {cancelling ? t('cutter.cancel.sheets') : line.toCut > 0 ? t('cutter.fact.sheetsNeed', { n: num(line.toCut) }) : t('cutter.fact.sheets')}
          </label>
          <div className="inp">
            <input
              id={`fn-${line.lineId}`}
              inputMode="numeric"
              autoComplete="off"
              value={n}
              onChange={(e) => {
                setN(e.target.value);
                setConfirmDiff(false);
              }}
            />
            <span className="u">{t('cutter.fact.pcs')}</span>
          </div>
        </div>
        <div className="fld big-in">
          <label htmlFor={`fw-${line.lineId}`}>{t('cutter.fact.weight')}</label>
          <div className="inp">
            <input id={`fw-${line.lineId}`} inputMode="decimal" autoComplete="off" value={w} onChange={(e) => setW(e.target.value)} />
            <span className="u">{t('stock.kg')}</span>
          </div>
        </div>
      </div>
      {confirmDiff && diff !== 0 && (
        <p className="warn" role="alert">
          <Icon name="alert" />
          {t(diff > 0 ? 'cutter.qty.more' : 'cutter.qty.less', { need: num(line.toCut), got: num(sheets!), diff: num(Math.abs(diff)) })}
        </p>
      )}
      <ErrorNote error={save.error} />
      {cancelling && <p className="muted small">{t('cutter.cancel.zero')}</p>}
      <button type="submit" className="btn primary xl" disabled={sheets === null || kg === null || save.isPending}>
        {confirmDiff && diff !== 0 ? t('cutter.qty.saveAnyway') : t('cutter.fact.save')}
      </button>
      {confirmDiff && diff !== 0 && (
        <button type="button" className="btn quiet xl" onClick={() => setConfirmDiff(false)}>
          {t('cutter.qty.fix')}
        </button>
      )}
    </form>
  );
}

/**
 * Экран резчика (ТЗ 1.1, раздел 6, экран 7; У-2): телефон, две кнопки —
 * «Взять рулон» и «Ввести остаток». Шапка — логотип на светлой подложке над бордовой полосой (DESIGN.md).
 */
export function CutterScreen({ me, onProfile }: { me: Me; onProfile: () => void }) {
  const { t } = useTranslation();
  const q = useQuery({ queryKey: ['cutter'], queryFn: ({ signal }) => api.cutter(signal), refetchInterval: 30_000 });
  const [taking, setTaking] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const mine = q.data?.mine ?? [];
  const facts = q.data?.facts ?? [];
  const rollCuts = q.data?.rollCuts ?? [];
  return (
    <div className="cutter">
      <div className="cut-top">
        <div className="mark">
          <img className="logo" src="/mars-paper-logo.svg" alt="Mars Paper" width={148} height={41} />
          <LangSwitch className="lang-m cut-lang" me={me} />
        </div>
        <div className="hn">
          {me.fullName} <span className="hi">· {t('roles.cutter').toLowerCase()}</span>
        </div>
      </div>
      <div className="cutbody">
        {q.isPending && <p className="muted">{t('common.loading')}</p>}
        <ErrorNote error={q.error} />
        {taking ? (
          <TakeRoll onDone={() => setTaking(false)} />
        ) : (
          <>
            {saved && (
              <p className="ok-note" role="status">
                <Icon name="check" />
                {saved}
              </p>
            )}
            {mine.map((r) => (
              <RemainderForm key={r.id} roll={r} onSaved={setSaved} />
            ))}
            {facts.map((l) => (
              <FactForm key={l.lineId} line={l} onSaved={setSaved} />
            ))}
            {rollCuts.map((r) => (
              <FactForm
                key={r.lineId}
                roll={r}
                line={{ ...r, sheets: 0, reservedKg: '0', recheck: false, previous: null, madeBefore: 0, batchSheets: 0, batches: null, toCut: 0, cancelling: false }}
                onSaved={setSaved}
              />
            ))}
            {q.isSuccess && mine.length === 0 && facts.length === 0 && rollCuts.length === 0 && <p className="muted">{t('cutter.nothing')}</p>}
            <button type="button" className={`btn xl${mine.length ? '' : ' primary'}`} onClick={() => { setSaved(null); setTaking(true); }}>
              <Icon name="roll" />
              {mine.length ? t('cutter.takeMore') : t('cutter.take')}
            </button>
          </>
        )}
        <button type="button" className="btn quiet profile-link" onClick={onProfile}>
          <Icon name="user" />
          {t('nav.profile')}
        </button>
      </div>
    </div>
  );
}
