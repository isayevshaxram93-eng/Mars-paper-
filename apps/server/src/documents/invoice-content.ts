import type { InvoiceContent, InvoiceLine } from '@mars/shared';
import { sql } from 'drizzle-orm';
import type { Tx } from '../db/db.types';

const num = (v: string | null) => (v == null ? null : String(Number(v)));

/**
 * Содержимое счёта по заказам (У9-2, У9-4): позиции, цены и суммы — как в заказе сейчас.
 * Названия товара — по каталогу (марки не переводятся, R-184).
 */
export async function invoiceContent(tx: Tx, orderIds: string[]): Promise<InvoiceContent> {
  if (!orderIds.length) return { orders: [], total: 0 };
  const ids = sql.join(orderIds.map((x) => sql`${x}::uuid`), sql`, `);
  const { rows: orders } = await tx.execute<{ id: string; number: string; status: string; total: string }>(sql`
    select id, number, status, total from orders where id in (${ids}) order by number`);
  const { rows: lines } = await tx.execute<Record<string, unknown>>(sql`
    select l.order_id, l.kind, l.sheets, l.billed_sheets, l.billed_kg, l.sheet_width_cm, l.sheet_length_cm, l.unit_count, l.price, l.sum, l.reservation_id,
           p.category, p.density_gsm, m.name as m_name, t.name as t_name, f.width_cm, f.length_cm, f.sheets_per_pack,
           (select coalesce(sum(u.current_weight_kg), 0) from stock_units u where u.reservation_id = l.reservation_id)
             + (select coalesce(sum(-mv.delta_kg), 0) from stock_movements mv where mv.type = 'issue' and mv.reservation_id = l.reservation_id) as units_kg,
           (select count(*) from stock_units u where u.reservation_id = l.reservation_id)
             + (select count(*) from stock_movements mv where mv.type = 'issue' and mv.reservation_id = l.reservation_id) as units_n
      from order_lines l join products p on p.id = l.product_id join manufacturers m on m.id = p.manufacturer_id
      join material_types t on t.id = p.type_id join product_formats f on f.id = l.format_id
     where l.order_id in (${ids}) and l.state in ('open', 'issued') order by l.order_id, l.position`);
  const out: InvoiceContent = { orders: [], total: 0 };
  for (const o of orders) {
    const cancelled = o.status === 'cancelled';
    const ol: InvoiceLine[] = cancelled
      ? []
      : lines
          .filter((l) => l.order_id === o.id)
          .map((l) => {
            const kind = l.kind as string;
            const n = Number(l.units_n);
            const qtyUnit: InvoiceLine['qtyUnit'] = kind === 'sheets' ? 'sheets' : kind === 'packs' ? 'packs' : 'rolls';
            return {
              name: [l.m_name, l.t_name].join(' '),
              densityGsm: (l.density_gsm as number | null) ?? null,
              format: l.length_cm ? `${num(l.width_cm as string)}×${num(l.length_cm as string)}` : String(num(l.width_cm as string)),
              sheet: l.sheet_width_cm ? `${num(l.sheet_width_cm as string)}×${num(l.sheet_length_cm as string)}` : null,
              qty: kind === 'sheets' ? Number(l.billed_sheets ?? l.sheets) : n,
              qtyUnit,
              weightKg: kind === 'sheets' ? Number(l.billed_kg).toFixed(3) : kind === 'packs' ? null : Number(l.units_kg).toFixed(1),
              priceUnit: l.category === 'china_sheets' ? 'pack' : 'kg',
              price: Number(l.price),
              sum: Number(l.sum),
            };
          });
    const total = cancelled ? 0 : Number(o.total);
    out.orders.push({ id: o.id, number: o.number, cancelled, total, lines: ol });
    out.total += total;
  }
  return out;
}

/**
 * Обновление счетов при изменении суммы заказа (У9-4): действующий счёт получает новую версию под тем
 * же номером, прежние версии сохраняются. Вызывается в той же транзакции, что и изменение заказа.
 */
export async function refreshInvoices(tx: Tx, orderId: string, actorId: string | null, reason: string): Promise<void> {
  const { rows: inv } = await tx.execute<{ id: string; number: string; version: number }>(sql`
    select i.id, i.number, i.version from invoices i join invoice_orders io on io.invoice_id = i.id
     where io.order_id = ${orderId} and i.status = 'active' order by i.id for update of i`);
  for (const i of inv) {
    const { rows: ord } = await tx.execute<{ order_id: string }>(sql`select order_id from invoice_orders where invoice_id = ${i.id} order by position`);
    const content = await invoiceContent(tx, ord.map((r) => r.order_id));
    const { rows: last } = await tx.execute<{ content: InvoiceContent }>(sql`
      select content from invoice_versions where invoice_id = ${i.id} and version = ${i.version}`);
    if (JSON.stringify(last[0]?.content) === JSON.stringify(content)) continue;
    const version = i.version + 1;
    await tx.execute(sql`
      insert into invoice_versions (invoice_id, version, reason, total, content) values (${i.id}, ${version}, ${reason}, ${content.total}, ${JSON.stringify(content)}::jsonb)`);
    await tx.execute(sql`update invoices set version = ${version} where id = ${i.id}`);
    await tx.execute(sql`
      insert into audit_log (actor_id, action, object_type, object_id, old_values, new_values, reason)
      values (${actorId}, 'invoice.updated', 'invoice', ${i.id}, ${JSON.stringify({ version: i.version })}::jsonb,
              ${JSON.stringify({ number: i.number, version, total: content.total })}::jsonb, ${reason})`);
  }
}
