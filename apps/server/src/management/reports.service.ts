import { Inject, Injectable } from '@nestjs/common';
import { hasPermission, type DebtorRow, type ReportColumn, type ReportFilters, type ReportKind, type ReportSection, type ReportView } from '@mars/shared';
import type { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import type { AuthContext } from '../auth/auth.decorators';
import { Errors } from '../common/errors';
import type { Database } from '../db/client';
import { DB, PG_POOL } from '../db/db.tokens';
import type { DocLang } from '../documents/templates';

const UUID = /^[0-9a-f-]{36}$/i;
const DAY = 86_400_000;
const n = (v: unknown) => Number(v ?? 0);
const kg3 = (v: unknown) => (v == null ? null : Number(Number(v).toFixed(3)));

/** Тексты отчётов на двух языках: отчёт, Excel и PDF подписаны на языке сотрудника (У9-12). */
const L = {
  ru: {
    title: { sales: 'Продажи', payments: 'Оплаты', debts: 'Долги', discounts: 'Скидки', shipments: 'Отгрузки', stock: 'Склад', overdue: 'Анализ просроченной задолженности' },
    period: (a: string, b: string) => `с ${a} по ${b}`,
    onDate: (d: string) => `на ${d}`,
    now: 'на текущий момент',
    byManager: 'По менеджерам',
    byKind: 'По видам товара',
    byMethod: 'По способам оплаты',
    byDay: 'По дням',
    byClient: 'По клиентам',
    byBucket: 'По срокам просрочки',
    operations: 'Операции',
    cancelled: 'Отменённые оплаты',
    refunds: 'Возвраты аванса клиентам (выплачено)',
    reversals: 'Исправленные возвраты (обратная операция)',
    corrections: 'Корректировки накладных',
    units: 'Рулоны и пачки',
    groups: 'Остатки по видам',
    c: {
      manager: 'Менеджер', orders: 'Заказов', kg: 'Вес, кг', sum: 'Сумма, сум', kind: 'Вид товара', date: 'Дата', order: 'Заказ', client: 'Клиент', item: 'Товар',
      method: 'Способ', number: 'Номер', amount: 'Сумма, сум', who: 'Сотрудник', reason: 'Причина', count: 'Количество', debt: 'Долг, сум', overdue: 'Просрочено, сум',
      due: 'Срок оплаты', days: 'Дней просрочки', issued: 'Выдано, сум', paid: 'Оплачено, сум', bucket: 'Просрочка', lines: 'Позиций', discount: 'Скидка, сум',
      below: 'Ниже порога', approved: 'Одобрил', base: 'Цена по прайсу', perUnit: 'Скидка за ед.', price: 'Цена', qty: 'Кол-во', driver: 'Водитель', issuedBy: 'Выдал',
      group: 'Товар и формат', free: 'Свободно, кг', freeN: 'Свободно, шт.', reserved: 'В резерве, кг', cutting: 'В резке, кг', forSheets: 'Под листы, кг', unit: 'Рулон', state: 'Состояние',
      nearest: 'Ближайший срок', limit: 'Лимит, сум', used: 'Использовано, сум',
    },
    kinds: { 'roll_paper:rolls': 'Рулоны', 'roll_paper:sheets': 'Листы (резка)', 'laminate:rolls': 'Ламинация', 'china_sheets:packs': 'Листы из Китая' } as Record<string, string>,
    methods: { cash: 'Наличные', bank: 'Перечисление', card: 'Карта' } as Record<string, string>,
    buckets: { d30: 'до 30 дней', d60: '31–60 дней', d60plus: 'более 60 дней' } as Record<string, string>,
    states: { free: 'Свободен', reserved: 'В резерве', cutting: 'В резке' } as Record<string, string>,
    yes: 'да',
    total: 'Итого',
    s: { sum: 'Продано, сум', kg: 'Вес, кг', orders: 'Заказов', received: 'Получено, сум', cancelledSum: 'Отменено, сум', refunds: 'Возвращено клиентам, сум', reversed: 'Исправлено возвратов, сум', debt: 'Долг всего, сум', overdue: 'Просрочено, сум', clients: 'Должников', discount: 'Скидки, сум', below: 'Ниже порога', waybills: 'Накладных', rolls: 'Рулонов на складе', batches: 'Готовых партий листов' },
  },
  'uz-Latn': {
    title: { sales: 'Sotuvlar', payments: 'Toʻlovlar', debts: 'Qarzlar', discounts: 'Chegirmalar', shipments: 'Joʻnatmalar', stock: 'Ombor', overdue: 'Muddati oʻtgan qarzlar tahlili' },
    period: (a: string, b: string) => `${a} — ${b}`,
    onDate: (d: string) => `${d} holatiga`,
    now: 'hozirgi holat',
    byManager: 'Menejerlar boʻyicha',
    byKind: 'Tovar turlari boʻyicha',
    byMethod: 'Toʻlov usullari boʻyicha',
    byDay: 'Kunlar boʻyicha',
    byClient: 'Mijozlar boʻyicha',
    byBucket: 'Kechikish muddatlari boʻyicha',
    operations: 'Amallar',
    cancelled: 'Bekor qilingan toʻlovlar',
    refunds: 'Mijozlarga avans qaytarildi (toʻlangan)',
    reversals: 'Tuzatilgan qaytarishlar (teskari amal)',
    corrections: 'Yuk xatlariga tuzatishlar',
    units: 'Rulonlar va pachkalar',
    groups: 'Turlar boʻyicha qoldiqlar',
    c: {
      manager: 'Menejer', orders: 'Buyurtmalar', kg: 'Ogʻirlik, kg', sum: 'Summa, soʻm', kind: 'Tovar turi', date: 'Sana', order: 'Buyurtma', client: 'Mijoz', item: 'Tovar',
      method: 'Usul', number: 'Raqam', amount: 'Summa, soʻm', who: 'Xodim', reason: 'Sabab', count: 'Soni', debt: 'Qarz, soʻm', overdue: 'Muddati oʻtgan, soʻm',
      due: 'Toʻlov muddati', days: 'Kechikish kunlari', issued: 'Berilgan, soʻm', paid: 'Toʻlangan, soʻm', bucket: 'Kechikish', lines: 'Pozitsiyalar', discount: 'Chegirma, soʻm',
      below: 'Chegaradan past', approved: 'Tasdiqlagan', base: 'Prays narxi', perUnit: 'Birlik chegirmasi', price: 'Narx', qty: 'Soni', driver: 'Haydovchi', issuedBy: 'Berdi',
      group: 'Tovar va format', free: 'Boʻsh, kg', freeN: 'Boʻsh, dona', reserved: 'Zaxirada, kg', cutting: 'Kesishda, kg', forSheets: 'Varaqlar uchun, kg', unit: 'Rulon', state: 'Holat',
      nearest: 'Eng yaqin muddat', limit: 'Limit, soʻm', used: 'Ishlatilgan, soʻm',
    },
    kinds: { 'roll_paper:rolls': 'Rulonlar', 'roll_paper:sheets': 'Varaqlar (kesish)', 'laminate:rolls': 'Laminatsiya', 'china_sheets:packs': 'Xitoy varaqlari' } as Record<string, string>,
    methods: { cash: 'Naqd', bank: 'Oʻtkazma', card: 'Karta' } as Record<string, string>,
    buckets: { d30: '30 kungacha', d60: '31–60 kun', d60plus: '60 kundan ortiq' } as Record<string, string>,
    states: { free: 'Boʻsh', reserved: 'Zaxirada', cutting: 'Kesishda' } as Record<string, string>,
    yes: 'ha',
    total: 'Jami',
    s: { sum: 'Sotildi, soʻm', kg: 'Ogʻirlik, kg', orders: 'Buyurtmalar', received: 'Olindi, soʻm', cancelledSum: 'Bekor qilindi, soʻm', refunds: 'Mijozlarga qaytarildi, soʻm', reversed: 'Tuzatilgan qaytarishlar, soʻm', debt: 'Jami qarz, soʻm', overdue: 'Muddati oʻtgan, soʻm', clients: 'Qarzdorlar', discount: 'Chegirmalar, soʻm', below: 'Chegaradan past', waybills: 'Yuk xatlari', rolls: 'Ombordagi rulonlar', batches: 'Tayyor varaq partiyalari' },
  },
} as const;
type Lx = (typeof L)[DocLang];

const tz = `'Asia/Tashkent'`;
const fmtDate = (d: string) => d.split('-').reverse().join('.');
/** Сегодня по Ташкенту. */
export const todayTashkent = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent' }).format(new Date());
const bucketOf = (days: number) => (days <= 30 ? 'd30' : days <= 60 ? 'd60' : 'd60plus');

/**
 * Отчёты владельца (У9-10…У9-13, У9-27): данные одной функцией — и для экрана, и для Excel/PDF.
 * Продажи и скидки считаются по дате выдачи (У9-27); долги — на выбранную дату по истории выдач и
 * зачётов; прибыли нет (У9-11). Права проверяются здесь, на сервере.
 */
@Injectable()
export class ReportsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
  ) {}

  /** Какие отчёты доступны (У9-13). own — только свои заказы и своих клиентов. */
  access(ctx: AuthContext, kind: ReportKind): { own: boolean } {
    const u = ctx.user;
    if (hasPermission(u, 'reports.all')) return { own: false };
    if (hasPermission(u, 'reports.finance') && ['payments', 'debts', 'overdue'].includes(kind)) return { own: false };
    if (hasPermission(u, 'reports.own') && ['sales', 'discounts', 'debts', 'overdue'].includes(kind)) return { own: true };
    throw Errors.forbidden();
  }

  private scope(own: boolean, me: string, args: unknown[], o = 'o', c = 'c'): string {
    if (!own) return '';
    args.push(me);
    return ` and (${o}.manager_id = $${args.length} or ${c}.responsible_manager_id = $${args.length})`;
  }

  private filters(f: ReportFilters, args: unknown[], o = 'o', c = 'c'): string {
    let w = '';
    if (f.managerId && UUID.test(f.managerId)) {
      args.push(f.managerId);
      w += ` and ${o}.manager_id = $${args.length}`;
    }
    if (f.clientId && UUID.test(f.clientId)) {
      args.push(f.clientId);
      w += ` and ${c}.id = $${args.length}`;
    }
    return w;
  }

  private period(f: ReportFilters, args: unknown[], col: string): string {
    args.push(f.from, f.to);
    return ` and ${col} >= ($${args.length - 1}::date)::timestamp at time zone ${tz} and ${col} < ($${args.length}::date + 1)::timestamp at time zone ${tz}`;
  }

  /** Отбор по клиенту для всех таблиц отчёта — итоги совпадают с отбором на экране. */
  private client(f: ReportFilters, args: unknown[], colName: string): string {
    if (!f.clientId || !UUID.test(f.clientId)) return '';
    args.push(f.clientId);
    return ` and ${colName} = $${args.length}`;
  }

  private async managers(own: boolean) {
    if (own) return [];
    const { rows } = await this.pool.query(`select id, full_name from users where role in ('manager', 'chief_manager') order by full_name`);
    return rows.map((r) => ({ id: r.id, name: r.full_name }));
  }

  async build(ctx: AuthContext, kind: ReportKind, f: ReportFilters, lang: DocLang): Promise<ReportView> {
    const { own } = this.access(ctx, kind);
    const x = L[lang];
    let body: Pick<ReportView, 'summary' | 'sections'> & { period?: string };
    switch (kind) {
      case 'sales':
        body = await this.sales(ctx, f, own, x, false);
        break;
      case 'discounts':
        body = await this.sales(ctx, f, own, x, true);
        break;
      case 'payments':
        body = await this.payments(f, x);
        break;
      case 'debts':
      case 'overdue':
        body = await this.debtsReport(ctx, f, own, x, kind === 'overdue');
        break;
      case 'shipments':
        body = await this.shipments(f, x);
        break;
      case 'stock':
        body = await this.stock(x);
        break;
    }
    return {
      kind,
      title: x.title[kind],
      period: body.period ?? x.period(fmtDate(f.from), fmtDate(f.to)),
      generatedAt: new Date().toISOString(),
      filters: f,
      summary: body.summary,
      sections: body.sections,
      options: { managers: await this.managers(own) },
    };
  }

  // ---------- Продажи и скидки (по дате выдачи, У9-27) ----------

  private async sales(ctx: AuthContext, f: ReportFilters, own: boolean, x: Lx, discounts: boolean) {
    const args: unknown[] = [];
    let where = this.period(f, args, 'l.issued_at') + this.scope(own, ctx.user.id, args) + this.filters(f, args);
    if (f.category) {
      args.push(f.category);
      where += ` and (p.category || ':' || case when l.kind = 'sheets' then 'sheets' else l.kind end) = $${args.length}`;
    }
    if (discounts) where += ` and (l.discount > 0 or l.needs_approval)`;
    const { rows } = await this.pool.query(
      `select l.id, o.id as order_id, o.number, o.manager_id, m.full_name as manager, c.name as client, p.category, l.kind, l.issued_at, l.sum, l.price, l.base_price,
              l.discount, l.needs_approval, mf.name as m_name, t.name as t_name, p.density_gsm,
              case when l.kind = 'sheets' then l.billed_kg
                   when l.kind = 'packs' then null
                   else coalesce((select sum(-mv.delta_kg) from stock_movements mv where mv.type = 'issue' and mv.reservation_id = l.reservation_id), l.actual_kg) end as kg,
              case when l.kind = 'packs' then (select count(*) from stock_movements mv where mv.type = 'issue' and mv.reservation_id = l.reservation_id) end as packs,
              (select u.full_name from order_requests q join users u on u.id = q.decided_by where q.order_id = o.id and q.kind = 'price' and q.status = 'approved'
                order by q.decided_at desc limit 1) as approved_by
         from order_lines l join orders o on o.id = l.order_id join clients c on c.id = o.client_id join products p on p.id = l.product_id
         join manufacturers mf on mf.id = p.manufacturer_id join material_types t on t.id = p.type_id left join users m on m.id = o.manager_id
        where l.state = 'issued' ${where}
        order by l.issued_at, o.number`,
      args,
    );
    const kindKey = (r: Record<string, unknown>) => `${r.category}:${r.kind === 'sheets' ? 'sheets' : r.kind}`;
    const item = (r: Record<string, unknown>) => [r.m_name, r.t_name, r.density_gsm ? `${r.density_gsm}` : null].filter(Boolean).join(' ');
    const qtyOf = (r: Record<string, unknown>) => (r.kind === 'packs' ? n(r.packs) : n(r.kg));
    const discountOf = (r: Record<string, unknown>) => Math.round(n(r.discount) * qtyOf(r));
    const byManager = new Map<string, { manager: string; orders: Set<string>; kg: number; sum: number; lines: number; discount: number; below: number }>();
    const byKind = new Map<string, { kg: number; sum: number; orders: Set<string> }>();
    for (const r of rows) {
      const mk = r.manager_id as string;
      const g = byManager.get(mk) ?? { manager: r.manager ?? '—', orders: new Set(), kg: 0, sum: 0, lines: 0, discount: 0, below: 0 };
      g.orders.add(r.order_id);
      g.kg += n(r.kg);
      g.sum += n(r.sum);
      g.lines += 1;
      g.discount += discountOf(r);
      g.below += r.needs_approval ? 1 : 0;
      byManager.set(mk, g);
      const k = byKind.get(kindKey(r)) ?? { kg: 0, sum: 0, orders: new Set() };
      k.kg += n(r.kg);
      k.sum += n(r.sum);
      k.orders.add(r.order_id);
      byKind.set(kindKey(r), k);
    }
    const allOrders = new Set(rows.map((r) => r.order_id));
    const totalKg = rows.reduce((s, r) => s + n(r.kg), 0);
    const totalSum = rows.reduce((s, r) => s + n(r.sum), 0);
    const c = x.c;
    if (discounts) {
      const discountTotal = rows.reduce((s, r) => s + discountOf(r), 0);
      return {
        summary: [
          { label: x.s.discount, value: discountTotal, type: 'sum' as const },
          { label: x.s.below, value: rows.filter((r) => r.needs_approval).length, type: 'int' as const },
          { label: x.s.orders, value: allOrders.size, type: 'int' as const },
        ],
        sections: [
          {
            key: 'managers',
            title: x.byManager,
            columns: [col('manager', c.manager, 'text'), col('lines', c.lines, 'int'), col('discount', c.discount, 'sum'), col('below', c.below, 'int')],
            rows: [...byManager.entries()].map(([id, g]) => ({ id, manager: g.manager, lines: g.lines, discount: g.discount, below: g.below })),
            total: { manager: x.total, lines: rows.length, discount: discountTotal, below: rows.filter((r) => r.needs_approval).length },
            drill: { param: 'managerId' as const, key: 'id' },
          },
          {
            key: 'operations',
            title: x.operations,
            columns: [
              col('date', c.date, 'date'), col('order', c.order, 'text'), col('client', c.client, 'text'), col('manager', c.manager, 'text'), col('item', c.item, 'text'),
              col('base', c.base, 'sum'), col('perUnit', c.perUnit, 'sum'), col('price', c.price, 'sum'), col('qty', c.qty, 'kg'), col('discount', c.discount, 'sum'),
              col('below', c.below, 'text'), col('approved', c.approved, 'text'),
            ],
            rows: rows.map((r) => ({
              date: r.issued_at.toISOString(), order: r.number, client: r.client, manager: r.manager, item: item(r), base: n(r.base_price), perUnit: n(r.discount),
              price: n(r.price), qty: kg3(qtyOf(r)), discount: discountOf(r), below: r.needs_approval ? x.yes : '', approved: r.approved_by ?? '',
            })),
            total: { date: x.total, discount: discountTotal },
          },
        ] satisfies ReportSection[],
      };
    }
    return {
      summary: [
        { label: x.s.sum, value: totalSum, type: 'sum' as const },
        { label: x.s.kg, value: kg3(totalKg)!, type: 'kg' as const },
        { label: x.s.orders, value: allOrders.size, type: 'int' as const },
      ],
      sections: [
        {
          key: 'managers',
          title: x.byManager,
          columns: [col('manager', c.manager, 'text'), col('orders', c.orders, 'int'), col('kg', c.kg, 'kg'), col('sum', c.sum, 'sum')],
          rows: [...byManager.entries()].map(([id, g]) => ({ id, manager: g.manager, orders: g.orders.size, kg: kg3(g.kg), sum: g.sum })),
          total: { manager: x.total, orders: allOrders.size, kg: kg3(totalKg), sum: totalSum },
          drill: { param: 'managerId' as const, key: 'id' },
        },
        {
          key: 'kinds',
          title: x.byKind,
          columns: [col('kind', c.kind, 'text'), col('orders', c.orders, 'int'), col('kg', c.kg, 'kg'), col('sum', c.sum, 'sum')],
          rows: [...byKind.entries()].map(([k, g]) => ({ id: k, kind: x.kinds[k] ?? k, orders: g.orders.size, kg: kg3(g.kg), sum: g.sum })),
          total: { kind: x.total, orders: allOrders.size, kg: kg3(totalKg), sum: totalSum },
          drill: { param: 'category' as const, key: 'id' },
        },
        {
          key: 'operations',
          title: x.operations,
          columns: [col('date', c.date, 'date'), col('order', c.order, 'text'), col('client', c.client, 'text'), col('manager', c.manager, 'text'), col('kind', c.kind, 'text'), col('item', c.item, 'text'), col('kg', c.kg, 'kg'), col('sum', c.sum, 'sum')],
          rows: rows.map((r) => ({ date: r.issued_at.toISOString(), order: r.number, client: r.client, manager: r.manager, kind: x.kinds[kindKey(r)] ?? kindKey(r), item: item(r), kg: kg3(r.kg), sum: n(r.sum) })),
          total: { date: x.total, kg: kg3(totalKg), sum: totalSum },
        },
      ] satisfies ReportSection[],
    };
  }

  // ---------- Оплаты ----------

  private async payments(f: ReportFilters, x: Lx) {
    const args: unknown[] = [];
    let where = this.period(f, args, 'p.received_at');
    if (f.method && ['cash', 'bank', 'card'].includes(f.method)) {
      args.push(f.method);
      where += ` and p.method = $${args.length}`;
    }
    if (f.clientId && UUID.test(f.clientId)) {
      args.push(f.clientId);
      where += ` and p.client_id = $${args.length}`;
    }
    const { rows } = await this.pool.query(
      `select p.number, p.received_at, p.amount, p.method, p.status, c.name as client, u.full_name as who,
              to_char(p.received_at at time zone ${tz}, 'YYYY-MM-DD') as day
         from payments p join clients c on c.id = p.client_id left join users u on u.id = p.received_by where true ${where} order by p.received_at`,
      args,
    );
    const a2: unknown[] = [];
    const { rows: cancelled } = await this.pool.query(
      `select p.number, p.cancelled_at, p.amount, p.method, p.cancel_reason, c.name as client, u.full_name as who
         from payments p join clients c on c.id = p.client_id left join users u on u.id = p.cancelled_by
        where p.status = 'cancelled' ${this.period(f, a2, 'p.cancelled_at')} ${this.client(f, a2, 'p.client_id')} order by p.cancelled_at`,
      a2,
    );
    const a3: unknown[] = [];
    const { rows: refunds } = await this.pool.query(
      `select r.number, r.paid_at, r.amount, r.method, r.reason, c.name as client, u.full_name as who
         from refunds r join clients c on c.id = r.client_id left join users u on u.id = r.paid_by
        where r.status = 'paid' ${this.period(f, a3, 'r.paid_at')} ${this.client(f, a3, 'r.client_id')} order by r.paid_at`,
      a3,
    );
    // Выплаченные возвраты, исправленные обратной операцией (замечание №1, п. 14) — отдельно, по дате исправления.
    // Отмена подтверждения до выплаты деньги не двигала и в отчёт об оплатах не попадает (замечание №8).
    const a4: unknown[] = [];
    const { rows: reversals } = await this.pool.query(
      `select r.number, r.reversed_at, r.amount, r.method, r.reverse_reason, c.name as client, u.full_name as who
         from refunds r join clients c on c.id = r.client_id left join users u on u.id = r.reversed_by
        where r.status = 'reversed' and r.paid_at is not null ${this.period(f, a4, 'r.reversed_at')} ${this.client(f, a4, 'r.client_id')} order by r.reversed_at`,
      a4,
    );
    const posted = rows.filter((r) => r.status === 'posted');
    const sumOf = (rs: Array<Record<string, unknown>>) => rs.reduce((s, r) => s + n(r.amount), 0);
    const c = x.c;
    const byMethod = (['cash', 'bank', 'card'] as const).map((m) => ({ id: m, method: x.methods[m], count: posted.filter((r) => r.method === m).length, amount: sumOf(posted.filter((r) => r.method === m)) }));
    const days = [...new Set(posted.map((r) => r.day as string))];
    return {
      summary: [
        { label: x.s.received, value: sumOf(posted), type: 'sum' as const },
        { label: x.s.cancelledSum, value: sumOf(cancelled), type: 'sum' as const },
        { label: x.s.refunds, value: sumOf(refunds), type: 'sum' as const },
        { label: x.s.reversed, value: sumOf(reversals), type: 'sum' as const },
      ],
      sections: [
        {
          key: 'methods',
          title: x.byMethod,
          columns: [col('method', c.method, 'text'), col('count', c.count, 'int'), col('amount', c.amount, 'sum')],
          rows: byMethod,
          total: { method: x.total, count: posted.length, amount: sumOf(posted) },
          drill: { param: 'method' as const, key: 'id' },
        },
        {
          key: 'days',
          title: x.byDay,
          columns: [col('date', c.date, 'date'), col('count', c.count, 'int'), col('amount', c.amount, 'sum')],
          rows: days.map((d) => ({ date: d, count: posted.filter((r) => r.day === d).length, amount: sumOf(posted.filter((r) => r.day === d)) })),
          total: { date: x.total, count: posted.length, amount: sumOf(posted) },
        },
        {
          key: 'operations',
          title: x.operations,
          columns: [col('date', c.date, 'datetime'), col('number', c.number, 'text'), col('client', c.client, 'text'), col('method', c.method, 'text'), col('who', c.who, 'text'), col('amount', c.amount, 'sum')],
          rows: posted.map((r) => ({ date: r.received_at.toISOString(), number: r.number, client: r.client, method: x.methods[r.method], who: r.who, amount: n(r.amount) })),
          total: { date: x.total, amount: sumOf(posted) },
        },
        {
          key: 'cancelled',
          title: x.cancelled,
          columns: [col('date', c.date, 'datetime'), col('number', c.number, 'text'), col('client', c.client, 'text'), col('who', c.who, 'text'), col('reason', c.reason, 'text'), col('amount', c.amount, 'sum')],
          rows: cancelled.map((r) => ({ date: r.cancelled_at.toISOString(), number: r.number, client: r.client, who: r.who, reason: r.cancel_reason, amount: n(r.amount) })),
          total: { date: x.total, amount: sumOf(cancelled) },
        },
        {
          key: 'refunds',
          title: x.refunds,
          columns: [col('date', c.date, 'datetime'), col('number', c.number, 'text'), col('client', c.client, 'text'), col('method', c.method, 'text'), col('who', c.who, 'text'), col('reason', c.reason, 'text'), col('amount', c.amount, 'sum')],
          rows: refunds.map((r) => ({ date: r.paid_at.toISOString(), number: r.number, client: r.client, method: x.methods[r.method] ?? '', who: r.who, reason: r.reason, amount: n(r.amount) })),
          total: { date: x.total, amount: sumOf(refunds) },
        },
        {
          key: 'reversals',
          title: x.reversals,
          columns: [col('date', c.date, 'datetime'), col('number', c.number, 'text'), col('client', c.client, 'text'), col('method', c.method, 'text'), col('who', c.who, 'text'), col('reason', c.reason, 'text'), col('amount', c.amount, 'sum')],
          rows: reversals.map((r) => ({ date: r.reversed_at.toISOString(), number: r.number, client: r.client, method: x.methods[r.method] ?? '', who: r.who, reason: r.reverse_reason, amount: n(r.amount) })),
          total: { date: x.total, amount: sumOf(reversals) },
        },
      ] satisfies ReportSection[],
    };
  }

  // ---------- Долги на дату и анализ просрочки ----------

  /** Долг каждого заказа на конец дня D (Ф8-1): выдано до D − зачтено до D; срок оплаты — Ф8-3. */
  private async debtsAt(day: string, own: boolean, me: string, f: ReportFilters) {
    const args: unknown[] = [day];
    const where = this.scope(own, me, args) + this.filters(f, args);
    const { rows } = await this.pool.query(
      `with d as (select ($1::date + 1)::timestamp at time zone ${tz} as till)
       select o.id, o.number, o.due_at, o.client_id, c.name as client, o.manager_id, m.full_name as manager,
              coalesce((select sum(l.sum) from order_lines l where l.order_id = o.id and l.state = 'issued' and l.issued_at < d.till), 0)::bigint as issued,
              coalesce((select sum(a.amount) from payment_allocations a where a.order_id = o.id and a.at < d.till), 0)::bigint as paid, d.till
         from orders o join clients c on c.id = o.client_id left join users m on m.id = c.responsible_manager_id, d
        where o.status <> 'cancelled' and o.created_at < d.till ${where}`,
      args,
    );
    return rows
      .map((r) => {
        const debt = Math.max(0, n(r.issued) - n(r.paid));
        const till = new Date(r.till).getTime();
        const due = r.due_at ? new Date(r.due_at) : null;
        const days = due && due.getTime() < till && debt > 0 ? Math.max(1, Math.floor((till - DAY - due.getTime()) / DAY) + 1) : 0;
        return { ...r, debt, days, due, issued: n(r.issued), paid: n(r.paid) };
      })
      .filter((r) => r.debt > 0);
  }

  private async debtsReport(ctx: AuthContext, f: ReportFilters, own: boolean, x: Lx, overdueOnly: boolean) {
    const day = f.to;
    let rows = await this.debtsAt(day, own, ctx.user.id, f);
    if (overdueOnly || f.overdueOnly) rows = rows.filter((r) => r.days > 0);
    if (f.bucket) rows = rows.filter((r) => r.days > 0 && bucketOf(r.days) === f.bucket);
    const c = x.c;
    const total = rows.reduce((s, r) => s + r.debt, 0);
    const overdueSum = rows.filter((r) => r.days > 0).reduce((s, r) => s + r.debt, 0);
    const clients = new Map<string, { client: string; manager: string; debt: number; overdue: number; nearest: Date | null; days: number }>();
    for (const r of rows) {
      const g = clients.get(r.client_id) ?? { client: r.client, manager: r.manager ?? '—', debt: 0, overdue: 0, nearest: null, days: 0 };
      g.debt += r.debt;
      if (r.days > 0) g.overdue += r.debt;
      if (r.due && (!g.nearest || r.due < g.nearest)) g.nearest = r.due;
      g.days = Math.max(g.days, r.days);
      clients.set(r.client_id, g);
    }
    const detail: ReportSection = {
      key: 'operations',
      title: x.operations,
      columns: [col('order', c.order, 'text'), col('client', c.client, 'text'), col('manager', c.manager, 'text'), col('issued', c.issued, 'sum'), col('paid', c.paid, 'sum'), col('debt', c.debt, 'sum'), col('due', c.due, 'date'), col('days', c.days, 'int')],
      rows: rows
        .sort((a, b) => b.days - a.days || b.debt - a.debt)
        .map((r) => ({ order: r.number, client: r.client, manager: r.manager, issued: r.issued, paid: r.paid, debt: r.debt, due: r.due?.toISOString() ?? null, days: r.days || null })),
      total: { order: x.total, debt: total },
    };
    const summary = [
      { label: x.s.debt, value: total, type: 'sum' as const },
      { label: x.s.overdue, value: overdueSum, type: 'sum' as const },
      { label: x.s.clients, value: clients.size, type: 'int' as const },
    ];
    if (!overdueOnly) {
      return {
        period: x.onDate(fmtDate(day)),
        summary,
        sections: [
          {
            key: 'clients',
            title: x.byClient,
            columns: [col('client', c.client, 'text'), col('manager', c.manager, 'text'), col('debt', c.debt, 'sum'), col('overdue', c.overdue, 'sum'), col('nearest', c.nearest, 'date'), col('days', c.days, 'int')],
            rows: [...clients.entries()].sort((a, b) => b[1].debt - a[1].debt).map(([id, g]) => ({ id, client: g.client, manager: g.manager, debt: g.debt, overdue: g.overdue, nearest: g.nearest?.toISOString() ?? null, days: g.days || null })),
            total: { client: x.total, debt: total, overdue: overdueSum },
            drill: { param: 'clientId' as const, key: 'id' },
          },
          detail,
        ] satisfies ReportSection[],
      };
    }
    const over = rows.filter((r) => r.days > 0);
    const b = { d30: 0, d60: 0, d60plus: 0 } as Record<string, number>;
    const bn = { d30: 0, d60: 0, d60plus: 0 } as Record<string, number>;
    const mgr = new Map<string, { manager: string; d30: number; d60: number; d60plus: number }>();
    for (const r of over) {
      const k = bucketOf(r.days);
      b[k]! += r.debt;
      bn[k]! += 1;
      const g = mgr.get(r.manager_id ?? '') ?? { manager: r.manager ?? '—', d30: 0, d60: 0, d60plus: 0 };
      g[k as 'd30']! += r.debt;
      mgr.set(r.manager_id ?? '', g);
    }
    return {
      period: x.onDate(fmtDate(day)),
      summary: [
        { label: x.s.overdue, value: overdueSum, type: 'sum' as const },
        { label: x.buckets.d30!, value: b.d30!, type: 'sum' as const },
        { label: x.buckets.d60!, value: b.d60!, type: 'sum' as const },
        { label: x.buckets.d60plus!, value: b.d60plus!, type: 'sum' as const },
      ],
      sections: [
        {
          key: 'buckets',
          title: x.byBucket,
          columns: [col('bucket', c.bucket, 'text'), col('orders', c.orders, 'int'), col('overdue', c.overdue, 'sum')],
          rows: (['d30', 'd60', 'd60plus'] as const).map((k) => ({ id: k, bucket: x.buckets[k], orders: bn[k]!, overdue: b[k]! })),
          total: { bucket: x.total, orders: over.length, overdue: overdueSum },
          drill: { param: 'bucket' as const, key: 'id' },
        },
        {
          key: 'managers',
          title: x.byManager,
          columns: [col('manager', c.manager, 'text'), col('d30', x.buckets.d30!, 'sum'), col('d60', x.buckets.d60!, 'sum'), col('d60plus', x.buckets.d60plus!, 'sum')],
          rows: [...mgr.entries()].map(([id, g]) => ({ id, ...g })),
          total: { manager: x.total, d30: b.d30!, d60: b.d60!, d60plus: b.d60plus! },
          drill: { param: 'managerId' as const, key: 'id' },
        },
        detail,
      ] satisfies ReportSection[],
    };
  }

  /** Список должников на сегодня (вкладка «Долги»): с лимитом и использованным (R-148). */
  async debtors(ctx: AuthContext, f: { managerId?: string; overdueOnly?: boolean }): Promise<DebtorRow[]> {
    const { own } = this.access(ctx, 'debts');
    const rows = await this.debtsAt(todayTashkent(), own, ctx.user.id, { from: todayTashkent(), to: todayTashkent(), managerId: f.managerId });
    const ids = [...new Set(rows.map((r) => r.client_id as string))];
    const { rows: lim } = await this.pool.query(
      `select c.id, c.credit_limit, c.responsible_manager_id,
              coalesce((select sum(case when o.credit = 'approved' then greatest(o.total - coalesce((select sum(a.amount) from payment_allocations a where a.order_id = o.id), 0), 0)
                                        else greatest(coalesce((select sum(l.sum) from order_lines l where l.order_id = o.id and l.state = 'issued'), 0)
                                                      - coalesce((select sum(a.amount) from payment_allocations a where a.order_id = o.id), 0), 0) end)
                          from orders o where o.client_id = c.id and o.status <> 'cancelled'), 0)::bigint as used
         from clients c where c.id = any($1::uuid[])`,
      [ids],
    );
    const any = hasPermission(ctx.user, 'reminders.any');
    const mine = hasPermission(ctx.user, 'reminders.own');
    const out = new Map<string, DebtorRow>();
    for (const r of rows) {
      const l = lim.find((x) => x.id === r.client_id);
      const g = out.get(r.client_id) ?? {
        clientId: r.client_id,
        clientName: r.client,
        managerId: l?.responsible_manager_id ?? null,
        managerName: r.manager,
        debt: 0,
        overdue: 0,
        nearestDue: null,
        overdueDays: 0,
        limit: n(l?.credit_limit),
        used: n(l?.used),
        buckets: { d30: 0, d60: 0, d60plus: 0 },
        canRemind: any || (mine && l?.responsible_manager_id === ctx.user.id),
      };
      g.debt += r.debt;
      if (r.days > 0) {
        g.overdue += r.debt;
        g.buckets[bucketOf(r.days)] += r.debt;
      }
      if (r.due && (!g.nearestDue || r.due.toISOString() < g.nearestDue)) g.nearestDue = r.due.toISOString();
      g.overdueDays = Math.max(g.overdueDays, r.days);
      out.set(r.client_id, g);
    }
    return [...out.values()].filter((d) => !f.overdueOnly || d.overdue > 0).sort((a, b) => b.overdue - a.overdue || b.debt - a.debt);
  }

  // ---------- Отгрузки ----------

  private async shipments(f: ReportFilters, x: Lx) {
    const args: unknown[] = [];
    let where = this.period(f, args, 'w.issued_at');
    if (f.clientId && UUID.test(f.clientId)) {
      args.push(f.clientId);
      where += ` and w.client_id = $${args.length}`;
    }
    const { rows } = await this.pool.query(
      `select w.number, w.issued_at, c.name as client, w.driver_name, w.driver_plate, u.full_name as issued_by,
              (select string_agg(distinct o.number, ', ') from waybill_lines wl join orders o on o.id = wl.order_id where wl.waybill_id = w.id) as orders,
              (select coalesce(sum(wl.weight_kg), 0) from waybill_lines wl where wl.waybill_id = w.id) as kg,
              (select coalesce(sum(wl.sum), 0) from waybill_lines wl where wl.waybill_id = w.id)::bigint as sum
         from waybills w join clients c on c.id = w.client_id left join users u on u.id = w.issued_by
        where w.status = 'issued' ${where} order by w.issued_at`,
      args,
    );
    const a2: unknown[] = [];
    const { rows: corr } = await this.pool.query(
      `select k.number, k.decided_at, k.reason, k.old_values, k.new_values, d.full_name as who
         from waybill_corrections k left join users d on d.id = k.decided_by where k.status = 'approved' ${this.period(f, a2, 'k.decided_at')} order by k.decided_at`,
      a2,
    );
    const c = x.c;
    const kgT = rows.reduce((s, r) => s + n(r.kg), 0);
    const sumT = rows.reduce((s, r) => s + n(r.sum), 0);
    return {
      summary: [
        { label: x.s.waybills, value: rows.length, type: 'int' as const },
        { label: x.s.kg, value: kg3(kgT)!, type: 'kg' as const },
        { label: x.s.sum, value: sumT, type: 'sum' as const },
      ],
      sections: [
        {
          key: 'operations',
          title: x.operations,
          columns: [col('date', c.date, 'datetime'), col('number', c.number, 'text'), col('client', c.client, 'text'), col('orders', c.order, 'text'), col('driver', c.driver, 'text'), col('issuedBy', c.issuedBy, 'text'), col('kg', c.kg, 'kg'), col('sum', c.sum, 'sum')],
          rows: rows.map((r) => ({ date: r.issued_at.toISOString(), number: r.number, client: r.client, orders: r.orders, driver: `${r.driver_name}, ${r.driver_plate}`, issuedBy: r.issued_by, kg: kg3(r.kg), sum: n(r.sum) })),
          total: { date: x.total, kg: kg3(kgT), sum: sumT },
        },
        {
          key: 'corrections',
          title: x.corrections,
          columns: [col('date', c.date, 'datetime'), col('number', c.number, 'text'), col('reason', c.reason, 'text'), col('who', c.approved, 'text')],
          rows: corr.map((r) => ({ date: r.decided_at.toISOString(), number: r.number, reason: `${r.reason}: ${r.old_values.plate} → ${r.new_values.plate}`, who: r.who })),
          total: null,
        },
      ] satisfies ReportSection[],
    };
  }

  // ---------- Склад (без себестоимости) ----------

  private async stock(x: Lx) {
    const { rows } = await this.pool.query(
      `select u.id, u.number, u.state, u.current_weight_kg as kg, p.category, mf.name as m_name, t.name as t_name, p.density_gsm, f.width_cm, f.length_cm, u.product_id, u.format_id
         from stock_units u join products p on p.id = u.product_id join manufacturers mf on mf.id = p.manufacturer_id
         join material_types t on t.id = p.type_id join product_formats f on f.id = u.format_id
        where u.state in ('free', 'reserved', 'cutting') order by mf.name, t.name, p.density_gsm, f.width_cm, u.number`,
    );
    const { rows: hold } = await this.pool.query(
      `select product_id, format_id, sum(weight_kg) as kg from reservations where kind = 'weight' and status = 'active' group by product_id, format_id`,
    );
    const { rows: batches } = await this.pool.query(`select count(*)::int as n from sheet_batches where status = 'available'`);
    const label = (r: Record<string, unknown>) =>
      `${[r.m_name, r.t_name, r.density_gsm ? `${r.density_gsm}` : null].filter(Boolean).join(' ')} · ${Number(r.width_cm)}${r.length_cm ? `×${Number(r.length_cm)}` : ''}`;
    const groups = new Map<string, { group: string; freeN: number; free: number; reserved: number; cutting: number; forSheets: number }>();
    for (const r of rows) {
      const k = `${r.product_id}:${r.format_id}`;
      const g = groups.get(k) ?? { group: label(r), freeN: 0, free: 0, reserved: 0, cutting: 0, forSheets: 0 };
      if (r.state === 'free') {
        g.freeN += 1;
        g.free += n(r.kg);
      }
      if (r.state === 'reserved') g.reserved += n(r.kg);
      if (r.state === 'cutting') g.cutting += n(r.kg);
      g.forSheets = n(hold.find((h) => `${h.product_id}:${h.format_id}` === k)?.kg);
      groups.set(k, g);
    }
    const c = x.c;
    const sumOf = (k: 'free' | 'reserved' | 'cutting' | 'forSheets') => kg3([...groups.values()].reduce((s, g) => s + g[k], 0));
    return {
      period: x.now,
      summary: [
        { label: x.s.rolls, value: rows.length, type: 'int' as const },
        { label: c.free, value: sumOf('free')!, type: 'kg' as const },
        { label: x.s.batches, value: batches[0].n, type: 'int' as const },
      ],
      sections: [
        {
          key: 'groups',
          title: x.groups,
          columns: [col('group', c.group, 'text'), col('freeN', c.freeN, 'int'), col('free', c.free, 'kg'), col('reserved', c.reserved, 'kg'), col('cutting', c.cutting, 'kg'), col('forSheets', c.forSheets, 'kg')],
          rows: [...groups.values()].map((g) => ({ ...g, free: kg3(g.free), reserved: kg3(g.reserved), cutting: kg3(g.cutting), forSheets: kg3(g.forSheets) })),
          total: { group: x.total, freeN: [...groups.values()].reduce((s, g) => s + g.freeN, 0), free: sumOf('free'), reserved: sumOf('reserved'), cutting: sumOf('cutting'), forSheets: sumOf('forSheets') },
        },
        {
          key: 'units',
          title: x.units,
          columns: [col('unit', c.unit, 'text'), col('group', c.group, 'text'), col('state', c.state, 'text'), col('kg', c.kg, 'kg')],
          rows: rows.map((r) => ({ unit: r.number, group: label(r), state: x.states[r.state] ?? r.state, kg: kg3(r.kg) })),
          total: null,
        },
      ] satisfies ReportSection[],
    };
  }

  async logExport(ctx: AuthContext, kind: ReportKind, format: 'xlsx' | 'pdf', f: ReportFilters, ip: string | null) {
    await this.audit.write(this.db, { actorId: ctx.user.id, action: 'report.exported', objectType: 'report', objectId: kind, newValues: { format, ...f }, ip });
  }
}

function col(key: string, label: string, type: ReportColumn['type']): ReportColumn {
  return { key, label, type };
}
