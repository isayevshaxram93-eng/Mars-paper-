import { ROLES, type Role } from '@mars/shared';
import { randomInt } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  PASSWORD,
  clearAttempts,
  createTestApp,
  createUser,
  ensureOwner,
  loginAs,
  type Agent,
  type CreatedUser,
  type TestApp,
} from './helpers';

/** Вымышленный производитель — уникальный для каждого теста. */
const mf = () => `TEST-${randomInt(100_000, 999_999)}`;

describe('каталог и цены (ТЗ 1.1, раздел 3.3; Ц4-1…Ц4-4)', () => {
  let t: TestApp;
  const agents = {} as Record<Role, Agent>;
  const users = {} as Record<Role, CreatedUser>;

  beforeAll(async () => {
    t = await createTestApp();
    await clearAttempts(t.pool);
    users.owner = await ensureOwner(t.pool);
    agents.owner = await loginAs(t.app, users.owner.login, users.owner.password);
    for (const role of ROLES.filter((r) => r !== 'owner')) {
      users[role] = await createUser(t.pool, role);
      agents[role] = await loginAs(t.app, users[role].login, PASSWORD);
    }
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    await clearAttempts(t.pool);
  });

  const gm = () => agents.chief_manager;

  async function rollProduct(over: Record<string, unknown> = {}) {
    const res = await gm()
      .post('/api/catalog/products')
      .send({ category: 'roll_paper', manufacturerName: mf(), typeName: 'FBB', densityGsm: 230, ...over })
      .expect(201);
    return res.body.id as string;
  }

  function setPrice(id: string, body: Record<string, unknown>, expectedEntryId: string | null = null, who = gm()) {
    return who.post(`/api/catalog/products/${id}/prices`).send({ maxDiscount: 0, ...body, expectedEntryId });
  }

  async function find(id: string, who = gm()) {
    const list = await who.get('/api/catalog?inactive=1').expect(200);
    return list.body.find((p: { id: string }) => p.id === id);
  }

  // Раздел 8 ТЗ: «Наличие» — все, кроме резчика; «Себестоимость, цены, скидки» — владелец и ГМ.
  it.each(ROLES)('%s: просмотр каталога и право менять цены', async (role) => {
    const id = await rollProduct();
    await setPrice(id, { basePrice: 15_000, maxDiscount: 500 }).expect(201);
    const view = await agents[role].get('/api/catalog');
    expect(view.status).toBe(role === 'cutter' ? 403 : 200);

    const manage = role === 'owner' || role === 'chief_manager';
    const cur = (await find(id)).price.entryId;
    const res = await setPrice(id, { basePrice: 16_000 }, cur, agents[role]);
    expect(res.status).toBe(manage ? 201 : 403);
    const create = await agents[role].post('/api/catalog/products').send({ category: 'roll_paper', manufacturerName: mf(), typeName: 'FBB', densityGsm: 250 });
    expect(create.status).toBe(manage ? 201 : 403);
    await agents[role].get(`/api/catalog/${id}/history`).expect(manage ? 200 : 403);
  });

  it('менеджер видит скидку и границу цены; кассир, бухгалтер и склад — только основную цену', async () => {
    const id = await rollProduct();
    await setPrice(id, { basePrice: 15_000, maxDiscount: 500, minPrice: 14_700 }).expect(201);
    const m = (await agents.manager.get('/api/catalog').expect(200)).body.find((p: { id: string }) => p.id === id);
    expect(m.price).toMatchObject({ basePrice: 15_000, maxDiscount: 500, minPrice: 14_700, managerFloor: 14_700, by: null });
    for (const role of ['cashier', 'accountant', 'warehouse'] as const) {
      const p = (await agents[role].get('/api/catalog').expect(200)).body.find((x: { id: string }) => x.id === id);
      expect(p.price).toMatchObject({ basePrice: 15_000, maxDiscount: null, minPrice: null, managerFloor: null });
    }
    // Себестоимости в каталоге нет ни у кого (№143, вводится при поступлении)
    expect(JSON.stringify(m)).not.toMatch(/cost/i);
  });

  it('один товар — одна карточка: повтор с другим написанием отклоняется (№14)', async () => {
    const name = mf();
    const id = await rollProduct({ manufacturerName: name, typeName: 'Крафт', densityGsm: 80 });
    const dup = await gm()
      .post('/api/catalog/products')
      .send({ category: 'roll_paper', manufacturerName: ` ${name.toLowerCase()} `, typeName: 'крафт', densityGsm: 80 })
      .expect(409);
    expect(dup.body).toMatchObject({ code: 'DUPLICATE', fields: { existingId: id } });
    // Справочник производителей тоже без дублей
    const refs = (await gm().get('/api/catalog/refs').expect(200)).body;
    expect(refs.manufacturers.filter((m: { name: string }) => m.name.toLowerCase() === name.toLowerCase())).toHaveLength(1);
    // Другая плотность — другой товар
    await rollProduct({ manufacturerName: name, typeName: 'Крафт', densityGsm: 90 });
    // Та же марка в другой категории — другой товар
    await gm().post('/api/catalog/products').send({ category: 'china_sheets', manufacturerName: name, typeName: 'Крафт', densityGsm: 80 }).expect(201);
  });

  it('форматы: ширина рулона без дублей; цена рулона не зависит от ширины (№15)', async () => {
    const id = await rollProduct();
    await gm().post(`/api/catalog/products/${id}/formats`).send({ widthCm: '62' }).expect(201);
    await gm().post(`/api/catalog/products/${id}/formats`).send({ widthCm: '62,0' }).expect(409);
    await gm().post(`/api/catalog/products/${id}/formats`).send({ widthCm: '70.5' }).expect(201);
    await gm().post(`/api/catalog/products/${id}/formats`).send({ widthCm: '70', lengthCm: '100', sheetsPerPack: 250 }).expect(400);
    for (const bad of ['0', '-5', '1001', '62.55', 'abc']) {
      await gm().post(`/api/catalog/products/${id}/formats`).send({ widthCm: bad }).expect(400);
    }
    const p = await find(id);
    expect(p.formats.map((f: { widthCm: string }) => f.widthCm)).toEqual(['62', '70.5']);
    // Цена задаётся на товар, а не на формат
    await setPrice(id, { basePrice: 15_000, formatId: p.formats[0].id }).expect(400);
  });

  it('листы из Китая — цена за пачку своего формата (Ц4-3)', async () => {
    const res = await gm().post('/api/catalog/products').send({ category: 'china_sheets', manufacturerName: mf(), typeName: 'FBB', densityGsm: 250 }).expect(201);
    const id = res.body.id;
    await gm().post(`/api/catalog/products/${id}/formats`).send({ widthCm: '70' }).expect(400);
    const f1 = (await gm().post(`/api/catalog/products/${id}/formats`).send({ widthCm: '70', lengthCm: '100', sheetsPerPack: 100 }).expect(201)).body.id;
    const f2 = (await gm().post(`/api/catalog/products/${id}/formats`).send({ widthCm: '70', lengthCm: '100', sheetsPerPack: 250 }).expect(201)).body.id;
    await setPrice(id, { basePrice: 300_000 }).expect(400); // без формата нельзя
    await setPrice(id, { basePrice: 300_000, formatId: f1 }).expect(201);
    await setPrice(id, { basePrice: 700_000, maxDiscount: 20_000, formatId: f2 }).expect(201);
    const p = (await agents.manager.get('/api/catalog?category=china_sheets').expect(200)).body.find((x: { id: string }) => x.id === id);
    expect(p.price).toBeNull();
    expect(p.formats.map((f: { price: { basePrice: number } }) => f.price.basePrice)).toEqual([300_000, 700_000]);
  });

  it('ламинация: производитель + вид, без плотности, цена за кг (Ц4-4)', async () => {
    await gm().post('/api/catalog/products').send({ category: 'laminate', manufacturerName: mf(), typeName: 'Глянец', densityGsm: 30 }).expect(400);
    const res = await gm().post('/api/catalog/products').send({ category: 'laminate', manufacturerName: mf(), typeName: 'Глянец' }).expect(201);
    await gm().post(`/api/catalog/products/${res.body.id}/formats`).send({ widthCm: '105' }).expect(201);
    await setPrice(res.body.id, { basePrice: 42_000, maxDiscount: 1_000 }).expect(201);
    await gm().post('/api/catalog/products').send({ category: 'roll_paper', manufacturerName: mf(), typeName: 'FBB' }).expect(400);
    const refs = (await gm().get('/api/catalog/refs')).body;
    expect(refs.laminateTypes.map((x: { name: string }) => x.name)).toContain('Глянец');
    expect(refs.paperTypes.map((x: { name: string }) => x.name)).not.toContain('Глянец');
  });

  it('цены: целые сумы, без отрицательных, скидка меньше цены, минимум не выше цены (Ц4-2)', async () => {
    const id = await rollProduct();
    const bad = [
      { basePrice: 0 },
      { basePrice: -100 },
      { basePrice: 15_000.5 },
      { basePrice: 15_000, maxDiscount: -1 },
      { basePrice: 15_000, maxDiscount: 15_000 },
      { basePrice: 15_000, minPrice: 16_000 },
      { basePrice: 15_000, minPrice: 0 },
      { basePrice: 15_000, minQtyForDiscount: 'тонна' },
      { basePrice: '15000' },
    ];
    for (const b of bad) {
      const r = await setPrice(id, b);
      expect(r.status, JSON.stringify(b)).toBe(400);
    }
    // Даже прямой командой базы отрицательную цену не записать
    await expect(
      t.pool.query(`insert into price_entries (product_id, base_price, max_discount) values ($1, -1, 0)`, [id]),
    ).rejects.toThrow(/check/);
    await expect(
      t.pool.query(`insert into price_entries (product_id, base_price, max_discount) values ($1, 100.5, 0)`, [id]),
    ).rejects.toThrow(/check/);
  });

  it('история цен: старая и новая цена, дата, сотрудник; изменить историю нельзя (№94, №146)', async () => {
    const id = await rollProduct();
    const e1 = (await setPrice(id, { basePrice: 15_000, maxDiscount: 500 }).expect(201)).body.entryId;
    await setPrice(id, { basePrice: 15_500, maxDiscount: 500, minQtyForDiscount: '1000' }, e1, agents.owner).expect(201);
    const h = (await gm().get(`/api/catalog/${id}/history`).expect(200)).body;
    expect(h.map((x: { basePrice: number }) => x.basePrice)).toEqual([15_500, 15_000]);
    expect(h[0]).toMatchObject({ by: expect.any(String), minQtyForDiscount: '1000', massChange: false });
    await expect(t.pool.query('update price_entries set base_price = 1 where product_id = $1', [id])).rejects.toThrow(/нельзя/);
    await expect(t.pool.query('delete from price_entries where product_id = $1', [id])).rejects.toThrow(/нельзя/);
    const { rows } = await t.pool.query(
      `select old_values, new_values from audit_log where object_id = $1 and action = 'catalog.price_set' order by id`,
      [id],
    );
    expect(rows[1].old_values.basePrice).toBe(15_000);
    expect(rows[1].new_values.basePrice).toBe(15_500);
  });

  it('два руководителя одновременно меняют одну цену — сохраняется одна, вторая получает «уже изменено»', async () => {
    const id = await rollProduct();
    const e1 = (await setPrice(id, { basePrice: 15_000 }).expect(201)).body.entryId;
    const [a, b] = await Promise.all([
      setPrice(id, { basePrice: 15_100 }, e1, agents.owner),
      setPrice(id, { basePrice: 15_200 }, e1, gm()),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const h = (await gm().get(`/api/catalog/${id}/history`)).body;
    expect(h).toHaveLength(2);
  });

  it('несколько руководителей одновременно добавляют один товар — карточка одна', async () => {
    const name = mf();
    const results = await Promise.all(
      [agents.owner, gm(), agents.owner].map((a) =>
        a.post('/api/catalog/products').send({ category: 'roll_paper', manufacturerName: name, typeName: 'Лайнер', densityGsm: 120 }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(2);
    const { rows } = await t.pool.query(`select count(*)::int as n from manufacturers where lower(name) = lower($1)`, [name]);
    expect(rows[0].n).toBe(1);
  });

  it('массовое изменение: предпросмотр «старая → новая», округление, проверка минимальной цены (№147)', async () => {
    const name = mf();
    const a = await rollProduct({ manufacturerName: name, densityGsm: 200 });
    const b = await rollProduct({ manufacturerName: name, densityGsm: 230 });
    const c = await rollProduct({ manufacturerName: name, densityGsm: 250 });
    const ea = (await setPrice(a, { basePrice: 15_000 })).body.entryId;
    const eb = (await setPrice(b, { basePrice: 12_345, maxDiscount: 300 })).body.entryId;
    const ec = (await setPrice(c, { basePrice: 20_000, minPrice: 19_500 })).body.entryId;
    const refs = (await gm().get('/api/catalog/refs')).body;
    const mId = refs.manufacturers.find((m: { name: string }) => m.name === name).id;

    const body = { category: 'roll_paper', manufacturerId: mId, mode: 'percent', value: '-3.33' };
    const prev = (await gm().post('/api/catalog/mass-change/preview').send(body).expect(200)).body;
    const by = (id: string) => prev.find((r: { productId: string }) => r.productId === id);
    expect(by(a)).toMatchObject({ oldPrice: 15_000, newPrice: 14_501, problem: null }); // 14 500,5 → 14 501
    expect(by(b)).toMatchObject({ oldPrice: 12_345, newPrice: 11_934, problem: null }); // 11 933,9115 → 11 934
    expect(by(c)).toMatchObject({ oldPrice: 20_000, newPrice: 19_334, problem: 'min_above_base' });
    // Предпросмотр ничего не меняет
    expect((await find(a)).price.basePrice).toBe(15_000);

    const expected = { [a]: ea, [b]: eb, [c]: ec };
    const res = await gm().post('/api/catalog/mass-change/apply').send({ ...body, expected }).expect(200);
    expect(res.body.changed).toBe(2);
    expect((await find(a)).price.basePrice).toBe(14_501);
    expect((await find(b)).price).toMatchObject({ basePrice: 11_934, maxDiscount: 300 });
    expect((await find(c)).price.basePrice).toBe(20_000); // строка с нарушением не изменена
    expect((await gm().get(`/api/catalog/${a}/history`)).body[0].massChange).toBe(true);

    // Повтор со старым предпросмотром — цены уже другие, ничего не меняется
    await gm().post('/api/catalog/mass-change/apply').send({ ...body, expected }).expect(409);
    // Менеджер массово менять не может
    await agents.manager.post('/api/catalog/mass-change/preview').send(body).expect(403);
  });

  it('массовое изменение новой ценой для выбранных позиций', async () => {
    const id = await rollProduct();
    const e = (await setPrice(id, { basePrice: 15_000 })).body.entryId;
    const body = { category: 'roll_paper', itemIds: [id], mode: 'price', value: 16_000 };
    const prev = (await gm().post('/api/catalog/mass-change/preview').send(body).expect(200)).body;
    expect(prev).toEqual([expect.objectContaining({ productId: id, oldPrice: 15_000, newPrice: 16_000 })]);
    await gm().post('/api/catalog/mass-change/apply').send({ ...body, expected: { [id]: e } }).expect(200);
    for (const v of ['5%', '-95', 0, -1]) {
      await gm().post('/api/catalog/mass-change/preview').send({ ...body, mode: typeof v === 'number' ? 'price' : 'percent', value: v }).expect(400);
    }
  });

  it('убрать из продажи: товар не удаляется, менеджер его не видит, история остаётся', async () => {
    const id = await rollProduct();
    await setPrice(id, { basePrice: 15_000 }).expect(201);
    await gm().put(`/api/catalog/products/${id}/active`).send({ active: false }).expect(204);
    expect((await agents.manager.get('/api/catalog')).body.find((p: { id: string }) => p.id === id)).toBeUndefined();
    expect((await find(id)).active).toBe(false);
    await expect(t.pool.query('delete from products where id = $1', [id])).rejects.toThrow(/нельзя/);
    await gm().put(`/api/catalog/products/${id}/active`).send({ active: true }).expect(204);
    const { rows } = await t.pool.query(`select action from audit_log where object_id = $1 and action = 'catalog.product_state'`, [id]);
    expect(rows).toHaveLength(2);
  });

  it('прайс-лист для Excel: на языке сотрудника, только товары в продаже, без скидок и минимальных цен', async () => {
    const name = mf();
    const id = await rollProduct({ manufacturerName: name });
    await gm().post(`/api/catalog/products/${id}/formats`).send({ widthCm: '62' });
    await setPrice(id, { basePrice: 15_000, maxDiscount: 500, minPrice: 14_800 }).expect(201);
    const res = await agents.manager.get('/api/catalog/price-list.csv').expect(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    const text = res.text;
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text).toMatch(/Категория;Производитель/);
    const line = text.split('\r\n').find((l) => l.includes(name))!;
    expect(line).toBe(`Рулонная бумага;${name};FBB;230;62;;15000;за кг`);
    expect(text).not.toMatch(/14800|14500/);
  });
});
