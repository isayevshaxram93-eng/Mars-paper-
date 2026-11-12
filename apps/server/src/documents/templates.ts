import { HttpStatus } from '@nestjs/common';
import { missingRequisites } from '@mars/shared';
import { AppError } from '../common/errors';
import type { Requisites, WaybillView } from '@mars/shared';

export type DocLang = 'ru' | 'uz-Latn';

/** Тексты печатных форм на двух языках (К-4). Узбекские слова — с U+02BB (DESIGN.md). */
export const T = {
  ru: {
    waybill: 'Накладная',
    invoice: 'Счёт на оплату',
    no: '№',
    from: 'от',
    copy1: 'Экземпляр 1 — клиенту',
    copy2: 'Экземпляр 2 — бухгалтерии',
    supplier: 'Поставщик',
    client: 'Покупатель',
    orders: 'Заказы',
    driver: 'Водитель',
    phone: 'Телефон',
    plate: 'Госномер',
    item: 'Товар',
    size: 'Формат, размер',
    units: 'Рулоны, пачки',
    qty: 'Кол-во',
    weight: 'Вес, кг',
    price: 'Цена, сум',
    sum: 'Сумма, сум',
    total: 'Итого',
    totalWeight: 'Общий вес',
    kg: 'кг',
    sheets: 'л.',
    packs: 'пач.',
    rolls: 'рул.',
    perKg: 'за кг',
    perPack: 'за пачку',
    manager: 'Менеджер',
    issued: 'Выдал',
    received: 'Получил (водитель)',
    sign: 'подпись',
    stamp: 'М. П.',
    inn: 'ИНН',
    bank: 'Банк',
    mfo: 'МФО',
    account: 'Р/с',
    vat: 'Код НДС',
    oked: 'ОКЭД',
    director: 'Руководитель',
    chiefAccountant: 'Бухгалтер',
    note: 'Примечание',
    draft: 'Черновик — товар ещё не выдан',
    cancelled: 'Отменена',
    made: 'Документ сформирован программой Mars Paper',
    page: 'Страница',
    noRequisites: 'Реквизиты компании не заполнены (Управление → Настройки)',
    correction: 'Корректировка накладной',
    was: 'Было',
    became: 'Стало',
    reason: 'Причина',
    approvedBy: 'Подтвердил',
  },
  'uz-Latn': {
    waybill: 'Yuk xati',
    invoice: 'Toʻlov uchun hisob',
    no: '№',
    from: 'sana',
    copy1: '1-nusxa — mijozga',
    copy2: '2-nusxa — buxgalteriyaga',
    supplier: 'Yetkazib beruvchi',
    client: 'Xaridor',
    orders: 'Buyurtmalar',
    driver: 'Haydovchi',
    phone: 'Telefon',
    plate: 'Davlat raqami',
    item: 'Tovar',
    size: 'Format, oʻlcham',
    units: 'Rulonlar, pachkalar',
    qty: 'Soni',
    weight: 'Ogʻirlik, kg',
    price: 'Narx, soʻm',
    sum: 'Summa, soʻm',
    total: 'Jami',
    totalWeight: 'Umumiy ogʻirlik',
    kg: 'kg',
    sheets: 'var.',
    packs: 'pachka',
    rolls: 'rulon',
    perKg: 'kg uchun',
    perPack: 'pachka uchun',
    manager: 'Menejer',
    issued: 'Berdi',
    received: 'Oldi (haydovchi)',
    sign: 'imzo',
    stamp: 'M. O.',
    inn: 'STIR',
    bank: 'Bank',
    mfo: 'MFO',
    account: 'H/r',
    vat: 'QQS kodi',
    oked: 'IFUT',
    director: 'Rahbar',
    chiefAccountant: 'Buxgalter',
    note: 'Izoh',
    draft: 'Qoralama — tovar hali berilmagan',
    cancelled: 'Bekor qilingan',
    made: 'Hujjat Mars Paper dasturida tuzilgan',
    page: 'Sahifa',
    noRequisites: 'Kompaniya rekvizitlari toʻldirilmagan (Boshqaruv → Sozlamalar)',
    correction: 'Yuk xatiga tuzatish',
    was: 'Edi',
    became: 'Boʻldi',
    reason: 'Sabab',
    approvedBy: 'Tasdiqladi',
  },
} as const;
export type Texts = (typeof T)[DocLang];

export const esc = (v: unknown): string =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** 1 234 567 — целые сумы с пробелами между разрядами. */
export const sum = (n: number): string => Math.round(n).toLocaleString('ru-RU').replace(/ | /g, ' ');
export const kg = (v: string | null): string => (v == null ? '—' : Number(v).toLocaleString('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 3 }).replace(/ | /g, ' '));
/** Телефон: 998901234567 → +998 90 123-45-67. */
export const phone = (v: string): string => {
  const d = v.replace(/\D/g, '');
  const m = d.match(/^(?:998)?(\d{2})(\d{3})(\d{2})(\d{2})$/);
  return m ? `+998 ${m[1]} ${m[2]}-${m[3]}-${m[4]}` : `+${d}`;
};

/** Дата по времени Ташкента. */
export const date = (iso: string | Date, withTime = false): string =>
  new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric', ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}) }).format(new Date(iso));

/** Оформление печатных форм по DESIGN.md: бордовый бренда, чернила, тонкие линейки, табличные цифры. */
const CSS = `
@page { size: A4; margin: 14mm 14mm 16mm; }
* { box-sizing: border-box; }
body { margin: 0; font-family: 'Golos Text', 'Segoe UI', Arial, sans-serif; color: #1c1b1b; font-size: 10.5pt; line-height: 1.4; }
.page { page-break-after: always; }
.page:last-child { page-break-after: auto; }
.head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 2px solid #752531; padding-bottom: 10px; }
.head img { width: 170px; height: auto; }
.req { text-align: right; font-size: 9pt; color: #4a4646; }
.req b { color: #1c1b1b; font-size: 10pt; }
.missing { color: #8e2630; }
h1 { font-size: 16pt; margin: 14px 0 2px; font-weight: 700; }
.sub { color: #4a4646; font-size: 9.5pt; margin: 0 0 10px; display: flex; justify-content: space-between; gap: 12px; }
.mark { display: inline-block; border: 1px solid #8e2630; color: #8e2630; padding: 1px 8px; border-radius: 4px; font-size: 9pt; font-weight: 600; }
.parties { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 24px; margin: 8px 0 12px; }
.parties div { font-size: 10pt; }
.lbl { color: #6b6565; font-size: 8.5pt; text-transform: none; display: block; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
th { text-align: left; font-weight: 600; font-size: 8.5pt; color: #4a4646; border-bottom: 1px solid #1c1b1b; padding: 5px 6px; }
td { border-bottom: 1px solid #ddd6d4; padding: 5px 6px; vertical-align: top; font-size: 9.5pt; }
td.n, th.n { text-align: right; white-space: nowrap; }
td small { color: #6b6565; display: block; font-size: 8.5pt; }
tfoot td { border-bottom: 0; border-top: 1px solid #1c1b1b; font-weight: 700; }
.signs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 18px; margin-top: 26px; }
.sign { border-top: 1px solid #1c1b1b; padding-top: 3px; font-size: 8.5pt; color: #4a4646; min-height: 34px; }
.sign b { color: #1c1b1b; display: block; font-size: 9.5pt; }
.foot { margin-top: 18px; font-size: 8pt; color: #8a8383; display: flex; justify-content: space-between; }
.box { border: 1px solid #ddd6d4; border-radius: 6px; padding: 8px 10px; margin: 10px 0; }
`;

export function shell(fontCss: string, title: string, pages: string[]): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>${fontCss}<style>${CSS}</style></head><body>${pages
    .map((p) => `<section class="page">${p}</section>`)
    .join('')}</body></html>`;
}

/** Названия реквизитов для сообщения о запрете печати. */
const REQ_NAMES: Record<string, string> = { name: 'название компании', address: 'адрес', inn: 'ИНН', bank: 'банк', mfo: 'МФО банка', account: 'расчётный счёт' };

/**
 * Запрет печати без обязательных реквизитов (docs/22, п. 5): проверяется снимок реквизитов самого документа —
 * ранее оформленный документ печатается с реквизитами на дату оформления и не берёт новые.
 */
export function assertRequisites(r: Requisites | null | undefined): void {
  const miss = missingRequisites(r);
  if (miss.length) {
    throw new AppError(
      HttpStatus.CONFLICT,
      'REQUISITES_MISSING',
      `Печать запрещена: в документе не заполнены обязательные реквизиты компании — ${miss.map((f) => REQ_NAMES[f]).join(', ')}. Их вводят владелец или главный менеджер: «Управление» → «Настройки».`,
      { fields: { missing: miss.join(',') } },
    );
  }
}

/** Шапка: логотип и реквизиты компании (снимок на момент оформления, У9-17). */
export function header(logo: string, r: Requisites, t: Texts): string {
  const filled = Object.values(r).some((v) => typeof v === 'string' && v.trim());
  const lines = filled
    ? [
        `<b>${esc(r.name)}</b>`,
        esc(r.address),
        [r.inn && `${t.inn} ${esc(r.inn)}`, r.phone && esc(r.phone), r.email && esc(r.email)].filter(Boolean).join(' · '),
        [r.bank && `${t.bank}: ${esc(r.bank)}`, r.mfo && `${t.mfo} ${esc(r.mfo)}`, r.account && `${t.account} ${esc(r.account)}`].filter(Boolean).join(' · '),
        [r.vatCode && `${t.vat} ${esc(r.vatCode)}`, r.oked && `${t.oked} ${esc(r.oked)}`].filter(Boolean).join(' · '),
      ].filter(Boolean)
    : [`<span class="missing">${esc(t.noRequisites)}</span>`];
  return `<div class="head">${logo ? `<img src="${logo}" alt="Mars Paper">` : '<b>MARS PAPER</b>'}<div class="req">${lines.join('<br>')}</div></div>`;
}

const qty = (l: WaybillView['lines'][number], t: Texts) =>
  l.sheets ? `${sum(l.sheets)} ${t.sheets}` : l.packs ? `${sum(l.packs)} ${t.packs}` : l.units.length ? `${l.units.length} ${t.rolls}` : '—';

/** Накладная (R-169, У9-5): 2 экземпляра — клиенту и бухгалтерии. */
export function waybillHtml(w: WaybillView, opts: { logo: string; fontCss: string; lang: DocLang; requisites: Requisites; issuedBy: string | null }): string {
  const t = T[opts.lang];
  const managers = [...new Set(w.orders.map((o) => o.managerName).filter(Boolean))].join(', ');
  const rows = w.lines
    .map(
      (l, i) => `<tr>
        <td class="n">${i + 1}</td>
        <td>${esc(l.label)}<small>${esc(l.orderNumber)}</small></td>
        <td>${esc(l.format)}</td>
        <td>${l.units.map((u) => `${esc(u.number)} — ${kg(u.weightKg)}`).join('<br>') || '—'}</td>
        <td class="n">${qty(l, t)}</td>
        <td class="n">${kg(l.weightKg)}</td>
        <td class="n">${sum(l.price)}<small>${l.priceUnit === 'pack' ? t.perPack : t.perKg}</small></td>
        <td class="n">${sum(l.sum)}</td>
      </tr>`,
    )
    .join('');
  const page = (copy: string) => `
    ${header(opts.logo, opts.requisites, t)}
    <h1>${t.waybill} ${t.no} ${esc(w.number)} ${t.from} ${date(w.issuedAt ?? w.createdAt)}</h1>
    <p class="sub"><span>${esc(copy)}</span>${w.status === 'draft' || w.status === 'returned' ? `<span class="mark">${esc(t.draft)}</span>` : w.status === 'cancelled' ? `<span class="mark">${esc(t.cancelled)}</span>` : ''}</p>
    <div class="parties">
      <div><span class="lbl">${t.client}</span>${esc(w.clientName)}</div>
      <div><span class="lbl">${t.orders}</span>${w.orders.map((o) => esc(o.number)).join(', ')}</div>
      <div><span class="lbl">${t.driver}</span>${esc(w.originalDriver.name)}</div>
      <div><span class="lbl">${t.phone} · ${t.plate}</span>${esc(phone(w.originalDriver.phone))} · ${esc(w.originalDriver.plate)}</div>
    </div>
    <table>
      <thead><tr><th class="n">№</th><th>${t.item}</th><th>${t.size}</th><th>${t.units}</th><th class="n">${t.qty}</th><th class="n">${t.weight}</th><th class="n">${t.price}</th><th class="n">${t.sum}</th></tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr><td></td><td colspan="4">${t.total}</td><td class="n">${kg(w.totalKg)}</td><td></td><td class="n">${sum(w.total)}</td></tr></tfoot>
    </table>
    ${w.note ? `<div class="box"><span class="lbl">${t.note}</span>${esc(w.note)}</div>` : ''}
    <div class="signs">
      <div class="sign"><b>${esc(managers || w.createdBy || '')}</b>${t.manager}, ${t.sign}</div>
      <div class="sign"><b>${esc(opts.issuedBy ?? '')}</b>${t.issued}, ${t.sign}</div>
      <div class="sign"><b>${esc(w.originalDriver.name)}</b>${t.received}, ${t.sign}</div>
    </div>
    <div class="foot"><span>${t.stamp}</span><span>${t.made} · ${date(new Date(), true)}</span></div>`;
  return shell(opts.fontCss, `${t.waybill} ${w.number}`, [page(t.copy1), page(t.copy2)]);
}

/** Корректировка данных выданной накладной (У9-7): исходная накладная не меняется. */
export function correctionHtml(w: WaybillView, c: WaybillView['corrections'][number], opts: { logo: string; fontCss: string; lang: DocLang; requisites: Requisites }): string {
  const t = T[opts.lang];
  const row = (label: string, a: string, b: string) => `<tr><td>${esc(label)}</td><td>${esc(a)}</td><td>${esc(b)}</td></tr>`;
  const body = `
    ${header(opts.logo, opts.requisites, t)}
    <h1>${t.correction} ${t.no} ${esc(c.number)} ${t.from} ${date(c.decidedAt ?? c.createdAt)}</h1>
    <p class="sub"><span>${t.waybill} ${t.no} ${esc(w.number)} ${t.from} ${date(w.issuedAt ?? w.createdAt)} · ${esc(w.clientName)}</span>${c.status !== 'approved' ? `<span class="mark">${esc(t.draft)}</span>` : ''}</p>
    <table>
      <thead><tr><th></th><th>${t.was}</th><th>${t.became}</th></tr></thead>
      <tbody>
        ${row(t.driver, c.oldValues.name, c.newValues.name)}
        ${row(t.phone, phone(c.oldValues.phone), phone(c.newValues.phone))}
        ${row(t.plate, c.oldValues.plate, c.newValues.plate)}
        ${row(t.note, c.oldValues.note ?? '—', c.newValues.note ?? '—')}
      </tbody>
    </table>
    <div class="box"><span class="lbl">${t.reason}</span>${esc(c.reason)}</div>
    <div class="signs">
      <div class="sign"><b>${esc(c.createdBy ?? '')}</b>${t.manager}, ${t.sign}</div>
      <div class="sign"><b>${esc(c.decidedBy ?? '')}</b>${t.approvedBy}, ${t.sign}</div>
      <div class="sign"></div>
    </div>
    <div class="foot"><span>${t.stamp}</span><span>${t.made} · ${date(new Date(), true)}</span></div>`;
  return shell(opts.fontCss, `${t.correction} ${c.number}`, [body]);
}

const INV = {
  ru: {
    version: 'версия {v} от {d}',
    order: 'Заказ',
    cancelledOrder: 'заказ отменён',
    gsm: 'г/м²',
    cm: 'см',
    paidNow: 'Оплачено на {d}',
    leftNow: 'К оплате',
    pay: 'Оплата по заказам на дату печати',
    payNote: 'Оплата зачитывается в самые старые неоплаченные заказы клиента.',
    invalid: 'Счёт отменён',
  },
  'uz-Latn': {
    version: '{v}-versiya, {d}',
    order: 'Buyurtma',
    cancelledOrder: 'buyurtma bekor qilingan',
    gsm: 'g/m²',
    cm: 'sm',
    paidNow: '{d} holatiga toʻlangan',
    leftNow: 'Toʻlash kerak',
    pay: 'Chop etilgan sanadagi buyurtmalar boʻyicha toʻlov',
    payNote: 'Toʻlov mijozning eng eski toʻlanmagan buyurtmalariga hisoblanadi.',
    invalid: 'Hisob bekor qilingan',
  },
} as const;

/** Счёт на оплату (В-26, У9-2…У9-4): заказы клиента, версия документа, остаток к оплате на дату печати. */
export function invoiceHtml(
  v: import('@mars/shared').InvoiceView,
  opts: { logo: string; fontCss: string; lang: DocLang; requisites: Requisites },
): string {
  const t = T[opts.lang];
  const x = INV[opts.lang];
  const unit = (u: string) => (u === 'sheets' ? t.sheets : u === 'packs' ? t.packs : t.rolls);
  let i = 0;
  const body = v.content.orders
    .map((o) => {
      const head = `<tr><td colspan="7"><b>${x.order} ${esc(o.number)}</b>${o.cancelled ? ` — ${x.cancelledOrder}` : ''}</td></tr>`;
      const rows = o.lines
        .map(
          (l) => `<tr>
          <td class="n">${++i}</td>
          <td>${esc(l.name)}${l.densityGsm ? ` ${l.densityGsm} ${x.gsm}` : ''}</td>
          <td>${esc(l.format)} ${x.cm}${l.sheet ? `; ${esc(l.sheet)}` : ''}</td>
          <td class="n">${sum(l.qty)} ${unit(l.qtyUnit)}</td>
          <td class="n">${kg(l.weightKg)}</td>
          <td class="n">${sum(l.price)}<small>${l.priceUnit === 'pack' ? t.perPack : t.perKg}</small></td>
          <td class="n">${sum(l.sum)}</td></tr>`,
        )
        .join('');
      return head + rows;
    })
    .join('');
  const pay = v.money
    .map((m) => `<tr><td>${esc(m.number)}</td><td class="n">${sum(m.total)}</td><td class="n">${sum(m.paid)}</td><td class="n">${sum(m.left)}</td></tr>`)
    .join('');
  const now = date(new Date());
  const page = `
    ${header(opts.logo, opts.requisites, t)}
    <h1>${t.invoice} ${t.no} ${esc(v.number)} ${t.from} ${date(v.createdAt)}</h1>
    <p class="sub"><span>${v.version > 1 ? esc(x.version.replace('{v}', String(v.version)).replace('{d}', date(v.versions.find((y) => y.version === v.version)?.createdAt ?? v.createdAt))) : ''}</span>${v.status === 'cancelled' ? `<span class="mark">${x.invalid}</span>` : ''}</p>
    <div class="parties">
      <div><span class="lbl">${t.supplier}</span>${esc(opts.requisites.name || '—')}</div>
      <div><span class="lbl">${t.client}</span>${esc(v.clientName)}</div>
    </div>
    <table>
      <thead><tr><th class="n">№</th><th>${t.item}</th><th>${t.size}</th><th class="n">${t.qty}</th><th class="n">${t.weight}</th><th class="n">${t.price}</th><th class="n">${t.sum}</th></tr></thead>
      <tbody>${body}</tbody>
      <tfoot><tr><td></td><td colspan="5">${t.total}</td><td class="n">${sum(v.content.total)}</td></tr></tfoot>
    </table>
    <div class="box">
      <span class="lbl">${x.pay}</span>
      <table>
        <thead><tr><th>${x.order}</th><th class="n">${t.sum}</th><th class="n">${esc(x.paidNow.replace('{d}', now))}</th><th class="n">${x.leftNow}</th></tr></thead>
        <tbody>${pay}</tbody>
        <tfoot><tr><td>${t.total}</td><td class="n">${sum(v.money.reduce((s, m) => s + m.total, 0))}</td><td class="n">${sum(v.money.reduce((s, m) => s + m.paid, 0))}</td><td class="n">${sum(v.left)}</td></tr></tfoot>
      </table>
      <span class="lbl">${x.payNote}</span>
    </div>
    <div class="signs">
      <div class="sign"><b>${esc(opts.requisites.director ?? '')}</b>${t.director}, ${t.sign}</div>
      <div class="sign"><b>${esc(opts.requisites.accountant ?? '')}</b>${t.chiefAccountant}, ${t.sign}</div>
      <div class="sign"><b>${esc(v.createdBy ?? '')}</b>${t.manager}, ${t.sign}</div>
    </div>
    <div class="foot"><span>${t.stamp}</span><span>${t.made} · ${date(new Date(), true)}</span></div>`;
  return shell(opts.fontCss, `${t.invoice} ${v.number}`, [page]);
}

// ---------- Отчёты (У9-10, У9-12) ----------

type ReportView = import('@mars/shared').ReportView;
type Cell = string | number | null;

/** Значение ячейки отчёта так же, как на экране: сумы целые с разрядами, вес с тремя знаками. */
export function reportCell(v: Cell, type: import('@mars/shared').ColType): string {
  if (v === null || v === '') return '';
  // В строке итога в столбце даты стоит слово «Итого».
  if ((type === 'date' || type === 'datetime') && Number.isNaN(Date.parse(String(v)))) return String(v);
  if (type === 'sum' || type === 'int') return sum(Number(v));
  if (type === 'kg') return Number(v).toLocaleString('ru-RU', { minimumFractionDigits: 3, maximumFractionDigits: 3 }).replace(/ | /g, ' ');
  if (type === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v).split('-').reverse().join('.') : date(String(v));
  if (type === 'datetime') return date(String(v), true);
  return String(v);
}

export function reportHtml(r: ReportView, opts: { logo: string; fontCss: string; lang: DocLang; requisites: Requisites }): string {
  const t = T[opts.lang];
  const summary = r.summary.map((s) => `<div><span class="lbl">${esc(s.label)}</span><b>${esc(reportCell(s.value, s.type))}</b></div>`).join('');
  const sections = r.sections
    .map(
      (s) => `<h2>${esc(s.title)}</h2>
      <table>
        <thead><tr>${s.columns.map((c) => `<th${['sum', 'kg', 'int'].includes(c.type) ? ' class="n"' : ''}>${esc(c.label)}</th>`).join('')}</tr></thead>
        <tbody>${s.rows.map((row) => `<tr>${s.columns.map((c) => `<td${['sum', 'kg', 'int'].includes(c.type) ? ' class="n"' : ''}>${esc(reportCell(row[c.key] ?? null, c.type))}</td>`).join('')}</tr>`).join('')}</tbody>
        ${s.total ? `<tfoot><tr>${s.columns.map((c) => `<td${['sum', 'kg', 'int'].includes(c.type) ? ' class="n"' : ''}>${esc(reportCell(s.total![c.key] ?? null, c.type))}</td>`).join('')}</tr></tfoot>` : ''}
      </table>`,
    )
    .join('');
  const page = `
    ${header(opts.logo, opts.requisites, t)}
    <h1>${esc(r.title)}</h1>
    <p class="sub"><span>${esc(r.period)}</span><span>${t.made} · ${date(r.generatedAt, true)}</span></p>
    <div class="parties sum4">${summary}</div>
    ${sections}`;
  return shell(opts.fontCss, r.title, [page]).replace('</style>', 'h2{font-size:12pt;margin:16px 0 6px}.sum4{grid-template-columns:repeat(4,1fr)}.sum4 b{font-size:12pt;display:block}@page{size:A4 landscape}</style>');
}
