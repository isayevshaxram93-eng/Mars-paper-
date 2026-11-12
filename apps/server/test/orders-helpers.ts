import { randomInt } from 'node:crypto';
import type { Agent } from './helpers';

/** Вымышленный товар с форматом и ценой в каталоге. Цена за кг (пачку у листов из Китая). */
export async function pricedProduct(
  gm: Agent,
  category: 'roll_paper' | 'laminate' | 'china_sheets' = 'roll_paper',
  terms: { basePrice?: number; maxDiscount?: number; minPrice?: number | null; minQtyForDiscount?: string | null; cut?: { basePrice: number; maxDiscount: number; minPrice: number | null } | null } = {},
  widthCm = '62',
) {
  const p = await gm
    .post('/api/catalog/products')
    .send({ category, manufacturerName: `TEST-${randomInt(100_000, 999_999)}`, typeName: category === 'laminate' ? 'Глянец' : 'FBB', densityGsm: category === 'laminate' ? null : 230 })
    .expect(201);
  const f = await gm
    .post(`/api/catalog/products/${p.body.id}/formats`)
    .send(category === 'china_sheets' ? { widthCm: '70', lengthCm: '100', sheetsPerPack: 250 } : { widthCm })
    .expect(201);
  await gm
    .post(`/api/catalog/products/${p.body.id}/prices`)
    .send({
      formatId: category === 'china_sheets' ? f.body.id : null,
      basePrice: terms.basePrice ?? 15_000,
      maxDiscount: terms.maxDiscount ?? 500,
      minPrice: terms.minPrice ?? null,
      minQtyForDiscount: terms.minQtyForDiscount ?? null,
      // Цена с резкой (ВР-4): по умолчанию — те же условия, что без резки; null — не задана.
      ...(category === 'roll_paper'
        ? { cut: terms.cut === undefined ? { basePrice: terms.basePrice ?? 15_000, maxDiscount: terms.maxDiscount ?? 500, minPrice: terms.minPrice ?? null } : terms.cut }
        : {}),
    })
    .expect(201);
  return { productId: p.body.id as string, formatId: f.body.id as string };
}

/** Позиция «листы на резку». */
export function sheetsLine(g: { productId: string; formatId: string }, sheets: number, w = '62', l = '104', discount = 0) {
  return { kind: 'sheets', ...g, sheetWidthCm: w, sheetLengthCm: l, sheets, discount };
}

/** Заказ на листы, переданный в цех. Возвращает id заказа и позиции. */
export async function workshopOrder(manager: Agent, clientId: string, g: { productId: string; formatId: string }, sheets = 1, w = '62', l = '100') {
  const o = await manager.post('/api/orders').send({ clientId, lines: [sheetsLine(g, sheets, w, l)] });
  if (o.status !== 201) throw new Error(`Заказ не создан: ${o.status} ${JSON.stringify(o.body)}`);
  await manager.post(`/api/orders/${o.body.id}/workshop`).expect(204);
  const view = (await manager.get(`/api/orders/${o.body.id}`).expect(200)).body;
  return { orderId: o.body.id as string, lineId: view.lines[0].id as string };
}

/** Касса: клиент платит всё, что должен по заказам (Ф8-5, Ф8-9). Вымышленные деньги. */
export async function payAll(cashier: Agent, clientId: string): Promise<void> {
  const f = (await cashier.get(`/api/finance/clients/${clientId}`).expect(200)).body as { unpaid: number };
  if (f.unpaid > 0) {
    await cashier.post('/api/finance/payments').send({ clientId, amount: f.unpaid, method: 'cash', idempotencyKey: `t-${Date.now()}-${Math.random().toString(36).slice(2, 12)}` }).expect(201);
  }
}

/** Вымышленный водитель для накладных (№78). */
export const TEST_DRIVER = { name: 'Тестовый Водитель', phone: '901234567', plate: '01 A 123 BC' };

/**
 * Выдача по накладной (У9-5): creator (менеджер, ГМ, владелец) оформляет накладную, склад нажимает
 * «Выдано» с отметкой «Подписанный экземпляр получен». Если черновик на эти позиции уже есть
 * (прошлая попытка была заблокирована) — склад подтверждает его. Возвращает ответ последнего шага.
 */
export async function issueByWaybill(creator: Agent, warehouse: Agent, orderId: string, lineIds?: string[]) {
  const v = (await creator.get(`/api/orders/${orderId}`)).body as { lines: Array<{ id: string; state: string }>; inWaybill: string[] };
  const ids = lineIds ?? v.lines.filter((l) => l.state === 'open').map((l) => l.id);
  let id: string | null = null;
  if (ids.length && ids.every((x) => v.inWaybill?.includes(x))) {
    const open = (await creator.get(`/api/waybills?status=open&orderId=${orderId}`)).body as Array<{ id: string; status: string }>;
    id = open.find((w) => w.status === 'draft')?.id ?? null;
  }
  if (!id) {
    const c = await creator.post('/api/waybills').send({ lineIds: ids, driver: TEST_DRIVER });
    if (c.status !== 201) return c;
    id = c.body.id as string;
  }
  return warehouse.post(`/api/waybills/${id}/issue`).send({ signedCopy: true });
}

/** Вымышленные реквизиты ТОЛЬКО для тестовой базы: без обязательных реквизитов документы не печатаются (docs/22). */
export const TEST_REQUISITES = {
  name: 'ТЕСТ — ООО «Пример бумаги»',
  address: 'г. Ташкент, вымышленная ул., 1',
  inn: '000000000',
  bank: 'Тестовый банк',
  mfo: '00000',
  account: '20208000000000000000',
  phone: '',
  email: '',
};
export async function setRequisites(gm: Agent, company: Record<string, string> = TEST_REQUISITES): Promise<void> {
  await gm.put('/api/settings').send({ company }).expect(200);
}
