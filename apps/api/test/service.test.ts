// Waiters at work: their orders, taking dishes back, moving and joining tables.
// docs/architecture/05, sections 5.5 and 5.6.
import type { AddressInfo } from 'node:net';
import type { Floor, GuestHome, GuestVisit, Menu, OrderHistory, StaffOrder } from '@pos/contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Client,
  cart,
  category,
  dish,
  GUEST_ORIGIN,
  listen,
  newRestaurant,
  ok,
  ownerSql,
  startApp,
} from './helpers.ts';

let server: Awaited<ReturnType<typeof startApp>>;
let db: pg.Pool;
beforeAll(async () => {
  server = await startApp();
  db = ownerSql();
});
afterAll(async () => {
  await db.end();
  await server.stop();
});

const MANAGER_PIN = '5937';

/** Starts listening once, for the tests that read event streams. */
async function address() {
  if (!server.app.server.listening) await server.app.listen({ port: 0, host: '127.0.0.1' });
  return `http://127.0.0.1:${(server.app.server.address() as AddressInfo).port}`;
}

/** A restaurant at service: four tables, a small menu, a waiter signed in on a phone. */
async function atService() {
  const r = await newRestaurant(server.client);
  const add = async (path: string, body: object) => (await ok(r.owner.post(path, body))).id as string;
  const mains = await add('/menu/categories', category('Mains'));
  // Served at a time that is never now, to show that staff are not bound to it.
  const breakfast = await add('/menu/categories', category('Breakfast', { serve_from: '03:00', serve_until: '03:01' }));
  const options = [
    { name: 'Mild', price_paise: 0 },
    { name: 'Extra hot', price_paise: 1000 },
  ];
  const spice = await add('/menu/modifier-groups', { name: 'Spice', min_select: 1, max_select: 1, options });
  await add('/menu/items', dish(mains, 'Paneer Tikka'));
  await add('/menu/items', dish(mains, 'Biryani', { modifier_group_ids: [spice] }));
  await add('/menu/items', dish(breakfast, 'Poha', { variants: [{ name: 'Regular', price_paise: 6000 }] }));
  await ok(r.owner.post('/tables', { branch_id: r.branchId, area_id: null, seats: 4, labels: ['1', '2', '3', '4'] }));
  const menu: Menu = await ok(r.owner.get(`/menu?branch_id=${r.branchId}`));
  const find = (name: string) => {
    const found = menu.dishes.find((d) => d.name === name);
    if (!found) throw new Error(`No dish ${name}`);
    return found;
  };
  const variant = (name: string) => find(name).variants[0]?.id as string;
  const spiceOf = (name: string) =>
    menu.modifier_groups.find((g) => g.id === spice)?.options.find((o) => o.name === name)?.id as string;

  const phone = await r.enrol('Waiter phone', 'waiter');
  const waiterId = await r.addWithPin('waiter');
  await ok(phone.client.post('/device/pin-login', { staff_id: waiterId, pin: '4821' }));
  const managerId = await r.addWithPin('manager', MANAGER_PIN);

  const floor = (): Promise<Floor> => ok(r.owner.get(`/branches/${r.branchId}/floor`));
  const table = async (label: string) => {
    const found = (await floor()).tables.find((t) => t.label === label);
    if (!found) throw new Error(`No table ${label}`);
    return found;
  };
  const visitAt = async (label: string) => (await table(label)).session?.id ?? null;
  const order = async (label: string, items: object[], more: object = {}, by: Client = phone.client) =>
    by.post('/orders', {
      client_request_id: crypto.randomUUID(),
      table_id: (await table(label)).id,
      session_id: await visitAt(label),
      guest_count: null,
      items: items.map((item) => ({ quantity: 1, option_ids: [], instructions: null, ...item })),
      taken_seconds_ago: 0,
      taken_by: null,
      ...more,
    });
  const ordersOf = async (visitId: string): Promise<StaffOrder[]> =>
    (await ok(r.owner.get(`/sessions/${visitId}`))).orders;

  // QR codes for the guest phones.
  await ok(r.owner.put(`/branches/${r.branchId}/qr-ordering`, { enabled: true, approval_mode: 'auto' }));
  const codes = (await ok(r.owner.get(`/branches/${r.branchId}/qr-ordering`))).codes as {
    label: string;
    url: string;
  }[];
  const scan = async (label: string) => {
    const guest = server.phone();
    const token = codes.find((c) => c.label === label)?.url.split('/t/')[1];
    const home: GuestHome = await ok(guest.post(`/public/qr/${token}/join`));
    const paneer = home.menu.categories.flatMap((c) => c.dishes).find((d) => d.name === 'Paneer Tikka');
    const variant_id = paneer?.variants[0]?.id;
    return {
      guest,
      order: () => guest.post('/public/orders', cart(28000, [{ variant_id }], { confirm_repeat: true })),
      visit: (): Promise<GuestVisit> => ok(guest.get('/public/session')),
    };
  };
  return {
    ...r,
    phone,
    waiterId,
    managerId,
    variant,
    spiceOf,
    floor,
    table,
    visitAt,
    order,
    ordersOf,
    scan,
  };
}

const paneer = (r: Awaited<ReturnType<typeof atService>>, quantity = 1) => ({
  variant_id: r.variant('Paneer Tikka'),
  quantity,
});

describe('a waiter’s order', () => {
  it('seats the party, counts at once, and is made once however often it is sent', async () => {
    const r = await atService();
    const body = {
      client_request_id: crypto.randomUUID(),
      table_id: (await r.table('1')).id,
      session_id: null,
      guest_count: 3,
      items: [
        { ...paneer(r, 2), option_ids: [], instructions: 'Less oil' },
        { variant_id: r.variant('Biryani'), quantity: 1, option_ids: [r.spiceOf('Extra hot')], instructions: null },
      ],
      taken_seconds_ago: 30,
      taken_by: null,
    };
    const sent = await Promise.all([1, 2, 3].map(() => r.phone.client.post('/orders', body)));
    expect(sent.map((s) => s.status)).toEqual([201, 201, 201]);
    expect(new Set(sent.map((s) => s.body.order_id)).size).toBe(1);

    const table = await r.table('1');
    expect(table).toMatchObject({ status: 'occupied', session: { guest_count: 3, total_paise: 3 * 28000 + 1000 } });
    const [order] = await r.ordersOf(table.session?.id ?? '');
    expect(order).toMatchObject({ status: 'confirmed', source: 'waiter', taken_by: 'A waiter', table: '1' });
    // Placed when it was taken, not when it arrived.
    expect(Date.now() - Date.parse(order?.placed_at ?? '')).toBeGreaterThan(25_000);
  });

  it('adds to the party that is there, and follows it to another table', async () => {
    const r = await atService();
    await ok(r.order('1', [paneer(r)]));
    const visit = (await r.visitAt('1')) ?? '';
    const stale = { session_id: visit, table_id: (await r.table('1')).id };
    await ok(
      r.owner.post(`/sessions/${visit}/transfer`, { from_table_id: null, to_table_id: (await r.table('2')).id }),
    );
    // Taken on a phone that still showed table 1.
    await ok(r.order('1', [paneer(r)], stale));
    expect(await r.ordersOf(visit)).toHaveLength(2);
    expect(await r.visitAt('1')).toBeNull();
  });

  it('never goes to the next party at the table', async () => {
    const r = await atService();
    await ok(r.order('1', [paneer(r)]));
    const first = (await r.visitAt('1')) ?? '';
    await ok(r.owner.post(`/sessions/${first}/close`, { unpaid_reason: 'Not billed in this test' }));
    const tableId = (await r.table('1')).id;
    // Queued on a phone while the first party was still there.
    const late = await r.order('1', [paneer(r)], { session_id: first, table_id: tableId });
    expect(late.code).toBe('SESSION_CLOSED');

    // Taken for a free table 15 minutes ago, while meanwhile another party sat down.
    await ok(r.owner.post(`/tables/${tableId}/sessions`, { guest_count: 2 }));
    const old = await r.order('1', [paneer(r)], { session_id: null, taken_seconds_ago: 900 });
    expect(old.code).toBe('TABLE_CHANGED');
    // Taken just now: the waiter stands at the table and sees who sits there.
    await ok(r.order('1', [paneer(r)], { session_id: null }));
    expect(await r.ordersOf((await r.visitAt('1')) ?? '')).toHaveLength(1);
  });

  it('opens a table only while it is fresh', async () => {
    const r = await atService();
    expect((await r.order('3', [paneer(r)], { taken_seconds_ago: 900 })).code).toBe('TABLE_CHANGED');
    expect(await r.visitAt('3')).toBeNull();
  });

  it('is credited to the waiter who took it, if they really were signed in on that phone', async () => {
    const r = await atService();
    const colleague = await r.addWithPin('cashier', '7395');
    const stranger = await r.addWithPin('waiter', '3962');
    await ok(r.phone.client.post('/device/pin-login', { staff_id: colleague, pin: '7395' }));
    // The waiter took it before the phone was handed over.
    await ok(r.order('1', [paneer(r)], { taken_by: r.waiterId, taken_seconds_ago: 60 }));
    await ok(r.order('2', [paneer(r)], { taken_by: stranger }));
    const takenBy = async (label: string) => (await r.ordersOf((await r.visitAt(label)) ?? ''))[0]?.taken_by;
    expect(await takenBy('1')).toBe('A waiter');
    expect(await takenBy('2')).toBe('A cashier');
  });

  it('prices from the menu, may serve outside hours, but not what is sold out', async () => {
    const r = await atService();
    await ok(r.order('1', [{ variant_id: r.variant('Poha') }]));
    expect((await r.table('1')).session?.total_paise).toBe(6000);
    const biryani = { variant_id: r.variant('Biryani') };
    expect((await r.order('1', [biryani])).code).toBe('CHOICES_CHANGED');
    const id = (await ok(r.owner.get(`/menu?branch_id=${r.branchId}`))).dishes.find(
      (d: { name: string }) => d.name === 'Paneer Tikka',
    ).id;
    await ok(r.owner.put(`/branches/${r.branchId}/menu-items/${id}/availability`, { state: 'sold_out_today' }));
    expect((await r.order('1', [paneer(r)])).code).toBe('ITEM_UNAVAILABLE');
  });

  it('needs the permission and a table of this restaurant', async () => {
    const r = await atService();
    const other = await atService();
    const theirs = await r.order('1', [paneer(r)], { table_id: (await other.table('1')).id, session_id: null });
    expect(theirs.status).toBe(404);
    const kitchen = await r.enrol('Kitchen', 'kds');
    const cook = await r.addWithPin('kitchen', '8264');
    await ok(kitchen.client.post('/device/pin-login', { staff_id: cook, pin: '8264' }));
    expect((await r.order('1', [paneer(r)], {}, kitchen.client)).status).toBe(403);
  });
});

describe('taking a dish back', () => {
  async function served() {
    const r = await atService();
    await ok(r.order('1', [paneer(r, 3), { variant_id: r.variant('Poha'), quantity: 1 }]));
    const visit = (await r.visitAt('1')) ?? '';
    const [order] = await r.ordersOf(visit);
    if (!order) throw new Error('No order');
    const item = (name: string) => order.items.find((i) => i.name === name)?.id ?? '';
    return { ...r, visit, order, item };
  }

  it('is free while the kitchen has not started, and the bill follows', async () => {
    const r = await served();
    await ok(r.phone.client.post(`/order-items/${r.item('Paneer Tikka')}/cancel`, { quantity: 2, reason: 'Too much' }));
    const [order] = await r.ordersOf(r.visit);
    expect(order?.items[0]).toMatchObject({ quantity: 1, cancelled: { quantity: 2, reason: 'Too much' } });
    expect((await r.table('1')).session?.total_paise).toBe(28000 + 6000);
    const again = await r.phone.client.post(`/order-items/${r.item('Paneer Tikka')}/cancel`, {
      quantity: 2,
      reason: 'Too much',
    });
    expect(again.body.error.message).toBe('Only 1 left to cancel.');
  });

  it('needs a manager once cooking has started, and records who said yes', async () => {
    const r = await served();
    await db.query(`update app.order_items set prep_status = 'preparing' where id = $1`, [r.item('Paneer Tikka')]);
    const path = `/order-items/${r.item('Paneer Tikka')}/cancel`;
    const body = { quantity: 1, reason: 'Guest left' };
    expect((await r.phone.client.post(path, body)).code).toBe('APPROVAL_REQUIRED');
    // A waiter's own PIN is not a manager's.
    const self = await r.phone.client.post(path, { ...body, approval: { staff_id: r.waiterId, pin: '4821' } });
    expect([self.status, self.code]).toEqual([403, 'WRONG_PIN']);
    const { approvers } = await ok(r.phone.client.get(`/branches/${r.branchId}/approvers`));
    expect(approvers.map((a: { display_name: string }) => a.display_name)).toEqual(['A manager']);

    await ok(r.phone.client.post(path, { ...body, approval: { staff_id: r.managerId, pin: MANAGER_PIN } }));
    const { rows } = await db.query(
      'select approved_by_staff_id, prep_status_at_cancel from app.order_item_cancellations where order_item_id = $1',
      [r.item('Paneer Tikka')],
    );
    expect(rows).toEqual([{ approved_by_staff_id: r.managerId, prep_status_at_cancel: 'preparing' }]);
    // The PIN was for that one request: the next one asks again.
    expect((await r.phone.client.post(path, body)).code).toBe('APPROVAL_REQUIRED');
  });

  it('needs a manager after five minutes', async () => {
    const r = await served();
    await db.query(`update app.orders set decided_at = now() - interval '6 minutes' where id = $1`, [r.order.id]);
    const path = `/orders/${r.order.id}/cancel`;
    expect((await r.phone.client.post(path, { reason: 'Wrong table' })).code).toBe('APPROVAL_REQUIRED');
    // A manager may do it on their own.
    await ok(r.owner.post(path, { reason: 'Wrong table' }));
    const [order] = await r.ordersOf(r.visit);
    expect(order).toMatchObject({ status: 'cancelled', status_reason: 'Wrong table', total_paise: 0 });
    expect((await r.table('1')).session?.total_paise).toBe(0);
    expect((await r.owner.post(path, { reason: 'Again' })).code).toBe('ALREADY_CANCELLED');
  });

  it('locks a manager’s PIN after five wrong tries', async () => {
    const r = await served();
    await db.query(`update app.order_items set prep_status = 'ready' where order_id = $1`, [r.order.id]);
    const path = `/orders/${r.order.id}/cancel`;
    const wrong = { reason: 'Test', approval: { staff_id: r.managerId, pin: '1357' } };
    const answers = [];
    for (let i = 0; i < 6; i++) answers.push((await r.phone.client.post(path, wrong)).code);
    expect(answers).toEqual(['WRONG_PIN', 'WRONG_PIN', 'WRONG_PIN', 'WRONG_PIN', 'PIN_LOCKED', 'PIN_LOCKED']);
    const right = { reason: 'Test', approval: { staff_id: r.managerId, pin: MANAGER_PIN } };
    expect((await r.phone.client.post(path, right)).code).toBe('PIN_LOCKED');
    // Still signed in: a wrong PIN for an approval is not a sign-out.
    await ok(r.phone.client.get('/auth/me'));
    const { rows } = await db.query(
      `select count(*)::int as n from app.audit_logs where action = 'staff.pin_locked'
      and entity_id = $1`,
      [r.managerId],
    );
    expect(rows[0].n).toBe(1);
  });

  it('shows the guest what was taken back', async () => {
    const r = await atService();
    const g = await r.scan('2');
    const { order_id } = await ok(g.order());
    const [item] = (await g.visit()).orders[0]?.items ?? [];
    await ok(r.phone.client.post(`/order-items/${item?.id}/cancel`, { quantity: 1, reason: 'Sold out' }));
    const visit = await g.visit();
    expect(visit.orders[0]).toMatchObject({ id: order_id, status: 'cancelled', status_reason: 'Sold out' });
    expect(visit.orders[0]?.items[0]?.cancelled).toEqual({ quantity: 1, reason: 'Sold out' });
    expect(visit.total_paise).toBe(0);
  });

  it('is refused for an order that still waits', async () => {
    const r = await atService();
    await ok(r.owner.put(`/branches/${r.branchId}/qr-ordering`, { approval_mode: 'approve_all' }));
    const g = await r.scan('2');
    const { order_id } = await ok(g.order());
    expect((await r.phone.client.post(`/orders/${order_id}/cancel`, { reason: 'X' })).code).toBe('NOT_ACCEPTED');
  });
});

describe('moving and joining tables', () => {
  it('moves the party with its orders, calls and guests', async () => {
    const r = await atService();
    const g = await r.scan('1');
    await ok(g.order());
    await ok(g.guest.post('/public/service-requests', { kind: 'call_waiter' }));
    const visit = (await r.visitAt('1')) ?? '';
    const to = (await r.table('3')).id;
    await ok(r.phone.client.post(`/sessions/${visit}/transfer`, { from_table_id: null, to_table_id: to }));

    expect(await r.table('1')).toMatchObject({ status: 'available', session: null, requests: [] });
    expect(await r.table('3')).toMatchObject({ status: 'occupied', session: { id: visit } });
    expect((await r.table('3')).requests).toHaveLength(1);
    expect(await g.visit()).toMatchObject({ table: '3', requests: ['call_waiter'] });
    // The guest's next order arrives at the new table, and table 1 stays free.
    await ok(g.order());
    expect(await r.ordersOf(visit)).toHaveLength(2);
    expect(await r.visitAt('1')).toBeNull();

    await ok(r.order('2', [paneer(r)]));
    const busy = await r.phone.client.post(`/sessions/${visit}/transfer`, {
      from_table_id: null,
      to_table_id: (await r.table('2')).id,
    });
    expect(busy.code).toBe('TABLE_OCCUPIED');
  });

  it('joins two parties into one bill, and the guests of both follow', async () => {
    const r = await atService();
    const one = await r.scan('1');
    const two = await r.scan('2');
    await ok(one.order());
    await ok(two.order());
    await ok(r.order('2', [paneer(r)], { guest_count: 2 }));
    const keep = (await r.visitAt('1')) ?? '';
    const gone = (await r.visitAt('2')) ?? '';
    const table2 = (await r.table('2')).id;

    // A phone that has not seen the second party yet.
    const stale = await r.phone.client.post(`/sessions/${keep}/merge`, { table_id: table2, session_id: null });
    expect(stale.code).toBe('TABLE_CHANGED');
    await ok(r.phone.client.post(`/sessions/${keep}/merge`, { table_id: table2, session_id: gone }));

    const floor = await r.floor();
    const [t1, t2] = floor.tables;
    expect(t1?.session?.id).toBe(keep);
    expect(t2?.session?.id).toBe(keep);
    expect(t1?.session?.total_paise).toBe(3 * 28000);
    const orders = await r.ordersOf(keep);
    expect(orders.map((o) => o.table)).toEqual(['1 + 2', '1 + 2', '1 + 2']);
    expect(await r.ordersOf(gone)).toEqual([]);
    expect((await one.visit()).orders).toHaveLength(3);
    expect((await two.visit()).orders).toHaveLength(3);
    expect((await two.visit()).table).toBe('2');

    // A waiter phone that still knew the old visit, and a guest of it, both land in the new one.
    await ok(r.order('2', [paneer(r)], { session_id: gone, table_id: table2 }));
    await ok(two.order());
    expect(await r.ordersOf(keep)).toHaveLength(5);
    const { rows } = await db.query('select status, merged_into_id from app.table_sessions where id = $1', [gone]);
    expect(rows[0]).toEqual({ status: 'merged', merged_into_id: keep });

    // Table 2 leaves again; the party stays at 1.
    await ok(r.phone.client.post(`/sessions/${keep}/release`, { table_id: table2 }));
    expect(await r.visitAt('2')).toBeNull();
    expect((await r.phone.client.post(`/sessions/${keep}/release`, { table_id: (await r.table('1')).id })).code).toBe(
      'LAST_TABLE',
    );
  });

  it('adds a free table, and closes all of them at once', async () => {
    const r = await atService();
    await ok(r.order('1', [paneer(r)]));
    const visit = (await r.visitAt('1')) ?? '';
    await ok(r.phone.client.post(`/sessions/${visit}/merge`, { table_id: (await r.table('4')).id, session_id: null }));
    expect(await r.visitAt('4')).toBe(visit);
    await ok(r.owner.post(`/sessions/${visit}/close`, { unpaid_reason: 'Not billed in this test' }));
    expect((await r.floor()).tables.every((t) => t.status === 'available')).toBe(true);
  });

  it('names the table the party sat at when it left, even if a move committed while closing waited', async () => {
    const r = await atService();
    await ok(r.order('1', [paneer(r)]));
    const visit = (await r.visitAt('1')) ?? '';
    await ok(
      r.phone.client.post(`/sessions/${visit}/transfer`, { from_table_id: null, to_table_id: (await r.table('3')).id }),
    );
    await ok(r.owner.post(`/sessions/${visit}/close`, { unpaid_reason: 'Not billed in this test' }));
    // A close waits for the move's lock, but its now() is when it started: earlier than the move's.
    await db.query(
      `update app.table_session_tables set released_at = released_at + interval '1 second'
       where session_id = $1 and released_at < (select closed_at from app.table_sessions where id = $1)`,
      [visit],
    );
    const history: OrderHistory = await ok(r.owner.get(`/branches/${r.branchId}/orders/history`));
    expect(history.orders.map((o) => o.table)).toEqual(['3']);
  });

  it('keeps no record of a visit where nothing was ordered', async () => {
    const r = await atService();
    const { session } = await ok(r.owner.post(`/tables/${(await r.table('1')).id}/sessions`, { guest_count: 2 }));
    await ok(r.owner.post(`/sessions/${session.id}/close`, { unpaid_reason: 'Not billed in this test' }));
    const { rows } = await db.query('select status from app.table_sessions where id = $1', [session.id]);
    expect(rows[0].status).toBe('cancelled');
  });

  it('never splits orders that race with joining the tables', async () => {
    const r = await atService();
    await ok(r.order('1', [paneer(r)]));
    const guests = await Promise.all([1, 2, 3, 4, 5].map(() => r.scan('2')));
    await ok(guests[0]?.order() as Promise<{ status: number; body: unknown }>);
    const keep = (await r.visitAt('1')) ?? '';
    const gone = (await r.visitAt('2')) ?? '';
    const table2 = (await r.table('2')).id;
    const results = await Promise.all([
      ...guests.map((g) => g.order()),
      r.phone.client.post(`/sessions/${keep}/merge`, { table_id: table2, session_id: gone }),
      ...guests.map((g) => g.order()),
      r.order('2', [paneer(r)], { session_id: gone, table_id: table2 }),
    ]);
    expect(results.map((x) => x.status).filter((s) => s >= 400)).toEqual([]);
    const { rows } = await db.query(
      `select table_session_id, count(*)::int as n from app.orders where branch_id = $1 group by 1`,
      [r.branchId],
    );
    expect(rows).toEqual([{ table_session_id: keep, n: 1 + 1 + 10 + 1 }]);
    const live = await db.query(
      `select count(*)::int as n from app.table_sessions where branch_id = $1 and status = 'open'`,
      [r.branchId],
    );
    expect(live.rows[0].n).toBe(1);
  });

  it('tells the guests of the joined party, and ends their old stream', async () => {
    const r = await atService();
    const two = await r.scan('2');
    await ok(two.order());
    await ok(r.order('1', [paneer(r)]));
    const base = await address();
    const stream = await listen(base, '/public/events', two.guest.cookies, { origin: GUEST_ORIGIN });
    const keep = (await r.visitAt('1')) ?? '';
    await ok(
      r.owner.post(`/sessions/${keep}/merge`, {
        table_id: (await r.table('2')).id,
        session_id: await r.visitAt('2'),
      }),
    );
    await expect.poll(() => stream.changes().map((m) => m.data.type), { timeout: 2000 }).toEqual(['session.merged']);
    // The browser reconnects by itself, and is then let into the new visit.
    await expect.poll(() => stream.ended(), { timeout: 2000 }).toBe(true);
    const again = await listen(base, '/public/events', two.guest.cookies, { origin: GUEST_ORIGIN });
    expect(again.status).toBe(200);
    await Promise.all([stream.stop(), again.stop()]);
  });
});

describe('a call from a phone whose visit has ended', () => {
  it('reaches the phone when it is made and when staff end it', async () => {
    const r = await atService();
    const two = await r.scan('2');
    await ok(two.order());
    const visit = (await r.visitAt('2')) ?? '';
    const [order] = await r.ordersOf(visit);
    await ok(r.owner.post(`/orders/${order?.id}/cancel`, { reason: 'Guest changed mind' }));
    await ok(r.owner.post(`/sessions/${visit}/close`)); // nothing served: the visit is cancelled
    const stream = await listen(await address(), '/public/events', two.guest.cookies, { origin: GUEST_ORIGIN });

    const called: GuestVisit = await ok(two.guest.post('/public/service-requests', { kind: 'call_waiter' }));
    expect(called.requests).toEqual(['call_waiter']);
    await expect.poll(() => stream.changes().map((m) => m.data.type), { timeout: 2000 }).toEqual(['service.requested']);

    // A waiter seats the table and later closes it: the call ends with it.
    const { session } = await ok(r.owner.post(`/tables/${(await r.table('2')).id}/sessions`, { guest_count: 2 }));
    await ok(r.owner.post(`/sessions/${session.id}/close`, { unpaid_reason: 'Not billed in this test' }));
    await expect
      .poll(() => stream.changes().map((m) => m.data.type), { timeout: 2000 })
      .toEqual(['service.requested', 'service.resolved']);
    expect((await two.visit()).requests).toEqual([]);
    await stream.stop();
  });
});

describe('order history', () => {
  it('lists today for everyone, other days only for those who see reports', async () => {
    const r = await atService();
    for (let i = 0; i < 3; i++) await ok(r.order('1', [paneer(r)]));
    const path = `/branches/${r.branchId}/orders/history`;
    const today: OrderHistory = await ok(r.phone.client.get(path));
    expect(today.orders.map((o) => o.order_no)).toEqual([3, 2, 1]);
    const page: OrderHistory = await ok(r.phone.client.get(`${path}?before=3`));
    expect(page.orders.map((o) => o.order_no)).toEqual([2, 1]);
    expect((await r.phone.client.get(`${path}?date=2026-01-01`)).status).toBe(403);
    expect((await ok(r.owner.get(`${path}?date=2026-01-01`))).orders).toEqual([]);
  });

  it('knows the dishes sold most', async () => {
    const r = await atService();
    await ok(r.order('1', [paneer(r, 5), { variant_id: r.variant('Poha'), quantity: 2 }]));
    const { dish_ids } = await ok(r.phone.client.get(`/branches/${r.branchId}/popular-dishes`));
    const menu: Menu = await ok(r.owner.get(`/menu?branch_id=${r.branchId}`));
    expect(dish_ids.map((id: string) => menu.dishes.find((d) => d.id === id)?.name)).toEqual(['Paneer Tikka', 'Poha']);
  });
});
