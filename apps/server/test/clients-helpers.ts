import { randomInt } from 'node:crypto';
import type { Agent } from './helpers';

/** Вымышленный клиент с уникальными названием, телефоном и ИНН. */
export function fakeClient(over: Record<string, unknown> = {}) {
  const n = randomInt(10_000_000, 99_999_999);
  return {
    name: `Тест Клиент ${n}`,
    phone: `+998 9${String(n).slice(0, 1)} ${String(n).slice(1, 4)}-${String(n).slice(4, 6)}-${String(n).slice(6, 8)}`,
    inn: `3${String(n)}`,
    address: 'Ташкент, тестовая улица 1',
    ...over,
  };
}

/** Клиент сразу в базе: добавляет главный менеджер с указанным ответственным. */
export async function addClient(gm: Agent, managerId: string, over: Record<string, unknown> = {}): Promise<string> {
  const res = await gm.post('/api/clients').send({ ...fakeClient(over), managerId });
  if (res.status !== 201) throw new Error(`Клиент не создан: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}
