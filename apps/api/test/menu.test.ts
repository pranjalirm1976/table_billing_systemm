import type { Dish, Menu, TaxGroup } from '@pos/contracts';
import type pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { category, dish, newRestaurant, ORIGIN, ok, ownerSql, startApp } from './helpers.ts';

let server: Awaited<ReturnType<typeof startApp>>;
let db: pg.Pool;
let r: Awaited<ReturnType<typeof newRestaurant>>;
let starters = '';

beforeAll(async () => {
  server = await startApp();
  db = ownerSql();
  r = await newRestaurant(server.client);
  starters = (await ok(r.owner.post('/menu/categories', category('Starters')))).id;
});
afterAll(async () => {
  await db.end();
  await server.stop();
});

const menu = (): Promise<Menu> => ok(r.owner.get(`/menu?branch_id=${r.branchId}`));
const find = async (name: string) => (await menu()).dishes.find((d) => d.name === name) as Dish;
const add = async (name: string, more: object = {}) =>
  (await ok(r.owner.post('/menu/items', dish(starters, name, more)))).id as string;
/** What the form sends for an unchanged dish. */
const edited = ({ image_url, station_id, sold_out, id, ...rest }: Dish, more: object = {}) => ({ ...rest, ...more });

async function signInAs(role: string) {
  const { client } = await r.enrol(`Device ${role}`, 'pos');
  const id = await r.addWithPin(role);
  await ok(client.post('/device/pin-login', { staff_id: id, pin: '4821' }));
  return client;
}

describe('dishes', () => {
  it('saves sizes in order and keeps the ids of those that stay', async () => {
    const half = { name: 'Half', price_paise: 18000 };
    const full = { name: 'Full', price_paise: 32000 };
    const id = await add('Dal Makhani', { variants: [half, full], name_hi: 'दाल मखनी', short_code: '104' });
    const before = await find('Dal Makhani');
    expect(before).toMatchObject({ name_hi: 'दाल मखनी', short_code: '104', sold_out: null, version: 1 });
    expect(before.variants.map((v) => v.name)).toEqual(['Half', 'Full']);

    // Swap the two names, and add a third: a rename must not clash halfway.
    const [a, b] = before.variants;
    const variants = [
      { ...a, name: 'Full' },
      { ...b, name: 'Half' },
      { name: 'Family', price_paise: 60000 },
    ];
    await ok(r.owner.put(`/menu/items/${id}`, edited(before, { variants })));
    const after = await find('Dal Makhani');
    expect(after.variants.map((v) => [v.id, v.name])).toEqual([
      [a?.id, 'Full'],
      [b?.id, 'Half'],
      [expect.any(String), 'Family'],
    ]);

    // A removed size stays in the database for old orders, and its name can be used again.
    await ok(r.owner.put(`/menu/items/${id}`, edited(after, { variants: after.variants.slice(0, 1) })));
    const one = await find('Dal Makhani');
    const again = [...one.variants, { name: 'Family', price_paise: 70000 }];
    await ok(r.owner.put(`/menu/items/${id}`, edited(one, { variants: again })));
    const { rows } = await db.query('select count(*)::int as n from app.item_variants where menu_item_id = $1', [id]);
    expect(rows[0].n).toBe(4);
    expect((await find('Dal Makhani')).variants).toHaveLength(2);
  });

  it('tells the second of two people who edit the same dish', async () => {
    const id = await add('Samosa');
    const seen = await find('Samosa');
    const save = (price_paise: number) =>
      r.owner.put(`/menu/items/${id}`, edited(seen, { variants: [{ ...seen.variants[0], price_paise }] }));
    const results = await Promise.all([save(3000), save(4000)]);
    expect(results.map((x) => x.status).sort()).toEqual([204, 409]);
    expect(results.find((x) => x.status === 409)?.code).toBe('CHANGED_MEANWHILE');
  });

  it('names the field that is wrong', async () => {
    await add('Coded', { short_code: '7' });
    const twice = await r.owner.post('/menu/items', dish(starters, 'Other', { short_code: '7' }));
    expect([twice.status, twice.body.error.details.fields[0].field]).toEqual([409, 'short_code']);
    const price = { variants: [{ name: 'Regular', price_paise: null }] };
    const empty = await r.owner.post('/menu/items', dish(starters, 'Other', price));
    expect(empty.body.error.details.fields[0]).toMatchObject({ field: 'variants.0.price_paise' });
    expect((await r.owner.post('/menu/categories', category('STARTERS'))).code).toBe('ALREADY_EXISTS');
  });

  it('records price changes in the history', async () => {
    const id = await add('Lassi', { variants: [{ name: 'Regular', price_paise: 8000 }] });
    const before = await find('Lassi');
    const variants = [{ ...before.variants[0], price_paise: 9000 }];
    await ok(r.owner.put(`/menu/items/${id}`, edited(before, { variants })));
    const { entries } = await ok(r.owner.get('/audit-logs'));
    expect(entries[0]).toMatchObject({
      action: 'dish.changed',
      before: { price: 'Regular ₹80' },
      after: { price: 'Regular ₹90' },
    });
  });

  it('keeps a category until it is empty', async () => {
    const id = (await ok(r.owner.post('/menu/categories', category('Desserts')))).id;
    const kulfi = (await ok(r.owner.post('/menu/items', dish(id, 'Kulfi')))).id;
    expect((await r.owner.delete(`/menu/categories/${id}`)).code).toBe('CATEGORY_NOT_EMPTY');
    await ok(r.owner.delete(`/menu/items/${kulfi}`));
    await ok(r.owner.delete(`/menu/categories/${id}`));
    expect((await r.owner.post('/menu/items', dish(id, 'Late'))).status).toBe(404);
  });

  it('changes the order', async () => {
    const id = (await ok(r.owner.post('/menu/categories', category('Order')))).id;
    const ids: string[] = [];
    for (const name of ['One', 'Two', 'Three']) ids.push((await ok(r.owner.post('/menu/items', dish(id, name)))).id);
    await ok(r.owner.put('/menu/sort-order', { kind: 'dishes', ids: ids.toReversed() }));
    const names = (await menu()).dishes.filter((d) => d.category_id === id).map((d) => d.name);
    expect(names).toEqual(['Three', 'Two', 'One']);
  });

  it('offers choices, and drops them from dishes when they are removed', async () => {
    const option = (name: string, price_paise = 0) => ({ name, price_paise });
    const group = { name: 'Spice', min_select: 1, max_select: 1, options: [option('Mild'), option('Hot', 500)] };
    const id = (await ok(r.owner.post('/menu/modifier-groups', group))).id;
    await add('Tikka', { modifier_group_ids: [id] });
    expect((await find('Tikka')).modifier_group_ids).toEqual([id]);
    expect((await r.owner.post('/menu/modifier-groups', { ...group, max_select: 3 })).status).toBe(400);
    expect((await r.owner.put(`/menu/modifier-groups/${id}`, { ...group, version: 9 })).code).toBe('CHANGED_MEANWHILE');
    await ok(r.owner.put(`/menu/modifier-groups/${id}`, { ...group, name: 'Spice level', version: 1 }));
    expect((await menu()).modifier_groups[0]).toMatchObject({ name: 'Spice level', version: 2 });
    await ok(r.owner.delete(`/menu/modifier-groups/${id}`));
    expect((await find('Tikka')).modifier_group_ids).toEqual([]);
  });

  it('answers an unchanged menu without a body', async () => {
    const url = `/v1/menu?branch_id=${r.branchId}`;
    const first = await server.app.inject({ url, cookies: r.owner.cookies });
    const headers = { 'if-none-match': String(first.headers.etag) };
    const second = await server.app.inject({ url, cookies: r.owner.cookies, headers });
    expect([second.statusCode, second.body]).toEqual([304, '']);
    await add('New');
    expect((await server.app.inject({ url, cookies: r.owner.cookies, headers })).statusCode).toBe(200);
  });
});

describe('sold out', () => {
  it('can be set by the kitchen, which may not edit the menu', async () => {
    const id = await add('Fish Fry');
    const cook = await signInAs('kitchen');
    const set = (state: string) => cook.put(`/branches/${r.branchId}/menu-items/${id}/availability`, { state });
    expect((await cook.delete(`/menu/items/${id}`)).status).toBe(403);

    await ok(set('sold_out'));
    expect((await find('Fish Fry')).sold_out).toEqual({ until: null });
    await ok(set('sold_out_today'));
    const until = (await find('Fish Fry')).sold_out?.until ?? '';
    // 4:00 in the morning in India is 22:30 the evening before in UTC.
    expect(until).toMatch(/T22:30:00\.000Z$/);
    const hours = (Date.parse(until) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(0);
    expect(hours).toBeLessThanOrEqual(24);
    await ok(set('available'));
    expect((await find('Fish Fry')).sold_out).toBeNull();
  });

  it('does not disturb the station of the dish, nor the other way round', async () => {
    const body = { branch_id: r.branchId, name: 'Tandoor', late_after_minutes: 20 };
    const { station } = await ok(r.owner.post('/kitchen/stations', body));
    const id = await add('Naan', { station: { branch_id: r.branchId, station_id: station.id } });
    await ok(r.owner.put(`/branches/${r.branchId}/menu-items/${id}/availability`, { state: 'sold_out' }));
    expect(await find('Naan')).toMatchObject({ station_id: station.id, sold_out: { until: null } });
    const assign = (station_id: string | null) =>
      ok(r.owner.put(`/menu/categories/${starters}/station`, { branch_id: r.branchId, station_id }));
    await assign(null);
    expect(await find('Naan')).toMatchObject({ station_id: null, sold_out: { until: null } });

    await assign(station.id);
    await ok(r.owner.patch(`/kitchen/stations/${station.id}`, { is_active: false }));
    expect((await find('Naan')).station_id).toBeNull();
    const { stations } = await ok(r.owner.get(`/kitchen/stations?branch_id=${r.branchId}`));
    const last = await r.owner.patch(`/kitchen/stations/${stations[0].id}`, { is_active: false });
    expect(last.code).toBe('DEFAULT_STATION');
  });
});

describe('import', () => {
  const row = (name: string, price_paise: number, more: object = {}) => ({
    category: 'Mains',
    name,
    name_hi: null,
    description: null,
    short_code: null,
    food_type: 'veg',
    variants: [{ name: 'Regular', price_paise }],
    ...more,
  });

  it('adds new dishes and updates known ones without losing what the sheet does not say', async () => {
    const first = [row('Kadhai Paneer', 30000, { short_code: '201', description: 'Spicy' }), row('Jeera Rice', 15000)];
    expect(await ok(r.owner.post('/menu/import', { dishes: first }))).toEqual({
      added: 2,
      updated: 0,
      codes_skipped: [],
    });
    const before = await find('Kadhai Paneer');

    const second = [row('kadhai paneer', 32000), row('Palak Paneer', 29000, { short_code: '201' })];
    expect(await ok(r.owner.post('/menu/import', { dishes: second }))).toEqual({
      added: 1,
      updated: 1,
      codes_skipped: ['Palak Paneer (201)'],
    });
    const after = await find('Kadhai Paneer');
    expect(after).toMatchObject({ id: before.id, short_code: '201', description: 'Spicy', version: 2 });
    expect(after.variants).toEqual([{ id: before.variants[0]?.id, name: 'Regular', price_paise: 32000 }]);
    expect((await menu()).categories.filter((c) => c.name === 'Mains')).toHaveLength(1);
  });

  it('takes all or nothing', async () => {
    const bad = await r.owner.post('/menu/import', { dishes: [row('Good', 100), row('Bad', -1)] });
    expect(bad.status).toBe(400);
    expect(await find('Good')).toBeUndefined();
  });

  it('takes 1,000 dishes in one request', async () => {
    const dishes = Array.from({ length: 1000 }, (_, i) =>
      row(`Dish ${i}`, 10000 + i, { category: `Section ${i % 20}`, description: 'x'.repeat(300) }),
    );
    const big = await newRestaurant(server.client);
    expect(await ok(big.owner.post('/menu/import', { dishes }))).toMatchObject({ added: 1000 });
    const loaded: Menu = await ok(big.owner.get(`/menu?branch_id=${big.branchId}`));
    expect([loaded.categories.length, loaded.dishes.length]).toEqual([20, 1000]);
  });
});

describe('pictures', () => {
  const upload = (payload: Buffer, cookies = r.owner.cookies, type = 'image/jpeg') =>
    server.app.inject({
      method: 'POST',
      url: '/v1/menu/images',
      payload,
      cookies,
      headers: { 'content-type': type, origin: ORIGIN },
    });

  it('are made smaller, lose hidden data and are public', async () => {
    const photo = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#a52' } })
      .jpeg()
      .withExif({ IFD3: { GPSLatitude: '19/1 4/1 0/1' } })
      .toBuffer();
    const response = await upload(photo);
    expect(response.statusCode, response.body).toBe(200);
    const { image_path, image_url } = response.json();
    const stored = await fetch(image_url);
    expect(stored.headers.get('cache-control')).toContain('immutable');
    const meta = await sharp(Buffer.from(await stored.arrayBuffer())).metadata();
    expect(meta).toMatchObject({ format: 'webp', width: 800, height: 600 });
    expect(meta.exif).toBeUndefined();
    await add('With picture', { image_path });
    expect((await find('With picture')).image_url).toBe(image_url);
  });

  it('are refused when they are not pictures, or come from someone without the right', async () => {
    expect((await upload(Buffer.from('not a picture'))).json().error.code).toBe('NOT_AN_IMAGE');
    expect((await upload(Buffer.from('x'), {})).statusCode).toBe(401);
    const waiter = await signInAs('waiter');
    expect((await upload(Buffer.from('x'), waiter.cookies)).statusCode).toBe(403);
    expect((await upload(Buffer.from('x'), r.owner.cookies, 'text/html')).statusCode).toBe(415);
  });
});

describe('an ended plan', () => {
  it('stops menu editing but not the service', async () => {
    const ended = await newRestaurant(server.client);
    const id = (await ok(ended.owner.post('/menu/categories', category('Old')))).id;
    const curry = (await ok(ended.owner.post('/menu/items', dish(id, 'Curry')))).id;
    await ok(ended.owner.post('/tables', { branch_id: ended.branchId, area_id: null, seats: 4, labels: ['1'] }));
    await db.query(`update app.subscriptions set status = 'restricted' where restaurant_id = $1`, [
      ended.me.restaurant.id,
    ]);
    expect((await ended.owner.post('/menu/items', dish(id, 'New'))).code).toBe('PLAN_ENDED');
    const path = `/branches/${ended.branchId}`;
    await ok(ended.owner.put(`${path}/menu-items/${curry}/availability`, { state: 'sold_out' }));
    const { tables } = await ok(ended.owner.get(`${path}/floor`));
    await ok(ended.owner.post(`/tables/${tables[0].id}/sessions`, { guest_count: 2 }));
  });
});

describe('taxes', () => {
  const inDays = (days: number) =>
    new Date(Date.now() + 5.5 * 3_600_000 + days * 86_400_000).toISOString().slice(0, 10);
  const groups = async (): Promise<TaxGroup[]> => (await ok(r.owner.get('/tax-groups'))).tax_groups;
  const named = async (name: string) => (await groups()).find((g) => g.name === name);

  it('plans a new rate for a later day, and withdraws it', async () => {
    const rate = { kind: 'gst', rate_bps: 500, effective_from: inDays(-400) };
    const { tax_group } = await ok(r.owner.post('/tax-groups', { name: 'Food', hsn_sac: '996331', rate }));
    expect(tax_group).toMatchObject({ is_default: true, current: rate, planned: null });
    const { rows } = await db.query(
      'select component::text, rate_bps from app.tax_rates where tax_group_id = $1 order by 1',
      [tax_group.id],
    );
    expect(rows).toEqual([
      { component: 'cgst', rate_bps: 250 },
      { component: 'sgst', rate_bps: 250 },
    ]);

    const path = `/tax-groups/${tax_group.id}`;
    const next = { kind: 'gst', rate_bps: 1200, effective_from: inDays(10) };
    expect((await r.owner.post(`${path}/rates`, { ...next, effective_from: inDays(0) })).status).toBe(400);
    await ok(r.owner.post(`${path}/rates`, next));
    expect(await named('Food')).toMatchObject({ current: rate, planned: next });
    expect((await r.owner.post(`${path}/rates`, next)).code).toBe('RATE_PLANNED');
    await ok(r.owner.delete(`${path}/latest-rate`));
    expect(await named('Food')).toMatchObject({ current: rate, planned: null });
  });

  it('lets a typing mistake be corrected on the same day, but never an older rate', async () => {
    const wrong = { kind: 'vat', rate_bps: 2000, effective_from: inDays(0) };
    const { tax_group } = await ok(r.owner.post('/tax-groups', { name: 'Liquor', hsn_sac: null, rate: wrong }));
    const path = `/tax-groups/${tax_group.id}`;
    await ok(r.owner.delete(`${path}/latest-rate`));
    const right = { ...wrong, rate_bps: 1000 };
    await ok(r.owner.post(`${path}/rates`, right));
    await db.query(
      `update app.tax_rates set created_at = now() - interval '2 days', effective_from = effective_from - 2
       where tax_group_id = $1`,
      [tax_group.id],
    );
    expect((await r.owner.delete(`${path}/latest-rate`)).code).toBe('RATE_IN_USE');
    expect((await named('Liquor'))?.current?.rate_bps).toBe(1000);
  });

  it('has exactly one default', async () => {
    const liquor = await named('Liquor');
    await ok(r.owner.patch(`/tax-groups/${liquor?.id}`, { is_default: true }));
    expect((await groups()).filter((g) => g.is_default).map((g) => g.name)).toEqual(['Liquor']);
    expect((await r.owner.patch(`/tax-groups/${liquor?.id}`, { name: 'Food' })).code).toBe('ALREADY_EXISTS');
  });

  it('refuses a GST rate that cannot be halved', async () => {
    const rate = { kind: 'gst', rate_bps: 501, effective_from: inDays(0) };
    expect((await r.owner.post('/tax-groups', { name: 'Odd', hsn_sac: null, rate })).status).toBe(400);
  });
});
