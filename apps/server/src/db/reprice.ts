import { payableSheetsKgText, sheetsWeightRaw, sumSheets } from '@mars/shared';
import { sql } from 'drizzle-orm';
import { refreshInvoices } from '../documents/invoice-content';
import type { Database } from './client';

export const REPRICE_REASON = 'Пересчёт по новому правилу (ВР-16, docs/20): без +0,75 %, вес листов к оплате — целые кг';

/**
 * Однократный пересчёт заказов, оформленных по прежнему правилу +0,75 % (ВР-16, docs/20).
 * Пересчитываются только незавершённые заказы без выдачи и без единого зачёта оплаты; цена позиции
 * сохраняется (№94), меняется вес к оплате и сумма. Старая и новая сумма, разница, дата и причина —
 * в истории заказа и журнале. Признак pricing_rule = 'v2' ставится в той же транзакции, поэтому
 * повторный запуск ничего не меняет. Оплаченные, частично оплаченные, частично выданные и закрытые
 * заказы не трогаются — они остаются 'v1' и показываются главному менеджеру. Заказ без листов только
 * получает отметку нового правила: его сумма от правила не зависит, записи о пересчёте нет.
 */
export async function repriceLegacyOrders(db: Database): Promise<{ repriced: number }> {
  return db.transaction(async (tx) => {
    // Два одновременных запуска обновления идут по очереди.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('reprice-v2'))`);
    const { rows: orders } = await tx.execute<{ id: string; number: string; total: string }>(sql`
      select o.id, o.number, o.total from orders o
       where o.pricing_rule = 'v1' and o.status not in ('cancelled', 'closed', 'issued', 'partially_issued')
         and not exists (select 1 from order_lines l where l.order_id = o.id and l.state = 'issued')
         and not exists (select 1 from payment_allocations a where a.order_id = o.id)
       order by o.created_at, o.number for update`);
    let repriced = 0;
    for (const o of orders) {
      const { rows: lines } = await tx.execute<{ id: string; kind: string; sheets: number | null; billed_sheets: number | null; sheet_width_cm: string | null; sheet_length_cm: string | null; density_gsm: number | null; price: string; sum: string; billed_kg: string | null }>(sql`
        select l.id, l.kind, l.sheets, l.billed_sheets, l.sheet_width_cm, l.sheet_length_cm, p.density_gsm, l.price, l.sum, l.billed_kg
          from order_lines l join products p on p.id = l.product_id
         where l.order_id = ${o.id} and l.state in ('open', 'issued') order by l.position`);
      const changes: Array<Record<string, unknown>> = [];
      for (const l of lines) {
        if (l.kind === 'sheets') {
          const n = l.billed_sheets ?? l.sheets!;
          const raw = sheetsWeightRaw(String(Number(l.sheet_width_cm)), String(Number(l.sheet_length_cm)), l.density_gsm!, n);
          const sum = sumSheets(raw, Number(l.price));
          const kg = payableSheetsKgText(raw);
          await tx.execute(sql`update order_lines set billed_kg = ${kg}, sum = ${sum}, pricing_rule = 'v2' where id = ${l.id}`);
          changes.push({ line: l.id, sheets: n, kgBefore: l.billed_kg, kg, sumBefore: Number(l.sum), sum });
        } else {
          await tx.execute(sql`update order_lines set pricing_rule = 'v2' where id = ${l.id}`);
        }
      }
      await tx.execute(sql`update order_lines set pricing_rule = 'v2' where order_id = ${o.id}`);
      const { rows: t } = await tx.execute<{ total: string }>(sql`
        select coalesce(sum(sum), 0)::bigint as total from order_lines where order_id = ${o.id} and state in ('open', 'issued')`);
      const total = Number(t[0]!.total);
      const before = Number(o.total);
      // Без листов сумма не меняется (рулоны — по весу, пачки — по количеству): только отметка правила.
      if (!changes.length) {
        await tx.execute(sql`update orders set pricing_rule = 'v2' where id = ${o.id}`);
        continue;
      }
      repriced += 1;
      await tx.execute(sql`update orders set total = ${total}, pricing_rule = 'v2', version = version + 1, updated_at = now() where id = ${o.id}`);
      const data = { rule: 'v2', totalBefore: before, total, diff: total - before, reason: REPRICE_REASON, lines: changes };
      await tx.execute(sql`insert into order_events (order_id, by_id, type, data) values (${o.id}, null, 'repriced', ${JSON.stringify(data)}::jsonb)`);
      await tx.execute(sql`
        insert into audit_log (actor_id, action, object_type, object_id, old_values, new_values, reason)
        values (null, 'order.repriced', 'order', ${o.id}, ${JSON.stringify({ number: o.number, total: before })}::jsonb,
                ${JSON.stringify({ number: o.number, total, diff: total - before, rule: 'v2' })}::jsonb, ${REPRICE_REASON})`);
      // Счета с этим заказом получают новую версию под тем же номером (У9-4). Оплат нет — денег не касается.
      await refreshInvoices(tx, o.id, null, REPRICE_REASON);
    }
    return { repriced };
  });
}
