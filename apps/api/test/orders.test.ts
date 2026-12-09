// Guests order from their phones. docs/architecture/05, sections 5.3 and 5.4.
import type { AddressInfo } from 'node:net';
import { type Floor, type GuestHome, type GuestVisit, type Inbox, isServed, type QrOrdering } from '@pos/contracts';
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
  ORIGIN,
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

/** A restaurant that is open for QR orders, with three tables and a small menu. */
async function openRestaurant(settings: object = {}) {
  const r = await newRestaurant(server.client);
  const till = await r.enrol();
  const add = async (path: string, body: object) => (await ok(r.owner.post(path, body))).id as string;
  const mains = await add('/menu/categories', category('Mains'));
  const options = [
    { name: 'Mild', price_paise: 0 },
    { name: 'Extra hot', price_paise: 1000 },
  ];
  const spice = await add('/menu/modifier-groups', { name: 'Spice', min_select: 1, max_select: 1, options });
  const paneerId = await add('/menu/items', dish(mains, 'Paneer Tikka'));
  const variants = [
    { name: 'Half', price_paise: 18000 },
    { name: 'Full', price_paise: 32000 },
  ];
  await add('/menu/items', dish(mains, 'Biryani', { variants, modifier_group_ids: [spice] }));
  await ok(r.owner.post('/tables', { branch_id: r.branchId, area_id: null, seats: 4, labels: ['1', '2', '3'] }));
  const qrPath = `/branches/${r.branchId}/qr-ordering`;
  await ok(r.owner.put(qrPath, { enabled: true, ...settings }));

  const qr = (): Promise<QrOrdering> => ok(r.owner.get(qrPath));
  const tokenOf = async (label: string) =>
    (await qr()).codes?.find((c) => c.label === label)?.url.split('/t/')[1] as string;
  const scan = async (label: string, phone = server.phone()) => {
    const home: GuestHome = await ok(phone.post(`/public/qr/${await tokenOf(label)}/join`));
    const find = (name: string) => {
      const found = home.menu.categories.flatMap((c) => c.dishes).find((d) => d.name === name);
      if (!found) throw new Error(`No dish ${name}`);
      return found;
    };
    const order = (items: object[], total: number, more = {}) => phone.post('/public/orders', cart(total, items, more));
    return { phone, home, find, order, paneer: { variant_id: find('Paneer Tikka').variants[0]?.id } };
  };
  const inbox = (): Promise<Inbox> => ok(r.owner.get(`/branches/${r.branchId}/orders`));
  const table = async (label: string) => {
    const floor: Floor = await ok(r.owner.get(`/branches/${r.branchId}/floor`));
    const found = floor.tables.find((t) => t.label === label);
    if (!found) throw new Error(`No table ${label}`);
    return found;
  };
  const approve = async () =>
    ok(r.owner.post('/orders/approve', { order_ids: (await inbox()).waiting.map((o) => o.id) }));
  return { ...r, till, mains, paneerId, qr, qrPath, tokenOf, scan, inbox, table, approve };
}

const visitOf = (phone: Client): Promise<GuestVisit> => ok(phone.get('/public/session'));

describe('the table 3 scenario', () => {
  it('puts four phones that order at the same moment into one visit', async () => {
    const r = await openRestaurant();
    const guests = await Promise.all([1, 2, 3, 4].map(() => r.scan('3')));
    const sent = await Promise.all(guests.map((g) => g.order([g.paneer], 28000)));
    expect(sent.map((s) => s.status)).toEqual([200, 200, 200, 200]);

    const { waiting } = await r.inbox();
    expect(waiting.map((o) => o.order_no).sort()).toEqual([1, 2, 3, 4]);
    expect(waiting.map((o) => o.table)).toEqual(['3', '3', '3', '3']);
    const visits = await db.query('select 1 from app.table_sessions where branch_id = $1', [r.branchId]);
    expect(visits.rowCount).toBe(1);
    expect(await r.table('3')).toMatchObject({
      status: 'occupied',
      session: { total_paise: 0 },
      waiting: { total_paise: 4 * 28000 },
    });

    await r.approve();
    expect(await r.table('3')).toMatchObject({ waiting: null, session: { total_paise: 4 * 28000 } });
    const seen = await visitOf(guests[0]?.phone as Client);
    expect(seen.orders).toHaveLength(4);
    expect(seen.orders.filter((o) => o.mine)).toHaveLength(1);
    expect(seen.total_paise).toBe(4 * 28000);

    // The table is known now, so the next order goes through by itself.
    const more = await guests[1]?.order([{ ...guests[1].paneer, quantity: 2 }], 56000);
    expect(more?.body.visit.orders.at(-1).status).toBe('confirmed');
  });

  it('keeps busy tables apart', async () => {
    const r = await openRestaurant({ approval_mode: 'auto' });
    const guests = await Promise.all(['1', '1', '2', '2', '3', '3'].map((label) => r.scan(label)));
    const sent = await Promise.all(guests.map((g) => g.order([g.paneer], 28000)));
    expect(sent.map((s) => s.status)).toEqual(sent.map(() => 200));
    for (const label of ['1', '2', '3']) expect((await r.table(label)).session?.total_paise).toBe(56000);
    expect(
      (await ok(r.owner.get(`/branches/${r.branchId}/orders/history`))).orders.map(
        (o: { order_no: number }) => o.order_no,
      ),
    ).toEqual([6, 5, 4, 3, 2, 1]);
  });

  it('joins a party that a waiter seated', async () => {
    const r = await openRestaurant();
    const { session } = await ok(r.owner.post(`/tables/${(await r.table('1')).id}/sessions`, { guest_count: 4 }));
    const g = await r.scan('1');
    await ok(g.order([g.paneer], 28000));
    expect((await r.table('1')).session).toMatchObject({ id: session.id, guest_count: 4 });
    expect((await ok(r.owner.get(`/sessions/${session.id}`))).orders).toHaveLength(1);
  });
});

describe('a bad connection', () => {
  it('makes one order out of the same cart sent five times', async () => {
    const r = await openRestaurant();
    const g = await r.scan('1');
    const body = cart(28000, [g.paneer]);
    const sent = await Promise.all([1, 2, 3, 4, 5].map(() => g.phone.post('/public/orders', body)));
    expect(new Set(sent.map((s) => s.body.order_id)).size).toBe(1);
    expect((await r.inbox()).waiting).toHaveLength(1);
    // Even if ordering stopped meanwhile, the phone learns that its order arrived.
    await ok(r.owner.put(r.qrPath, { pause_minutes: 30 }));
    expect((await g.phone.post('/public/orders', body)).body.order_id).toBe(sent[0]?.body.order_id);
    const thief = await r.scan('1');
    expect((await thief.phone.post('/public/orders', body)).code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('asks before sending the same order twice', async () => {
    const r = await openRestaurant();
    const g = await r.scan('1');
    await ok(g.order([g.paneer], 28000));
    expect((await g.order([g.paneer], 28000)).code).toBe('POSSIBLE_REPEAT');
    expect((await g.order([{ ...g.paneer, quantity: 2 }], 56000)).status).toBe(200);
    expect((await g.order([g.paneer], 28000, { confirm_repeat: true })).status).toBe(200);
    const neighbour = await r.scan('1');
    expect((await neighbour.order([neighbour.paneer], 28000)).status).toBe(200);
  });
});

describe('the server decides', () => {
  it('the price, with sizes and choices', async () => {
    const r = await openRestaurant({ approval_mode: 'auto' });
    const g = await r.scan('1');
    const biryani = g.find('Biryani');
    const [half, full] = biryani.variants.map((v) => v.id);
    const [mild, hot] = biryani.choices[0]?.options.map((o) => o.id) ?? [];
    const cheap = await g.order([{ variant_id: full, option_ids: [hot] }], 100);
    expect(cheap).toMatchObject({ code: 'PRICE_CHANGED', body: { error: { details: { total_paise: 33000 } } } });
    expect((await g.order([{ variant_id: full }], 32000)).code).toBe('CHOICES_CHANGED');
    expect((await g.order([{ variant_id: full, option_ids: [mild, hot] }], 33000)).code).toBe('CHOICES_CHANGED');
    expect((await g.order([{ ...g.paneer, option_ids: [hot] }], 29000)).code).toBe('CHOICES_CHANGED');
    const items = [
      { variant_id: full, option_ids: [hot], quantity: 2, instructions: 'No onion' },
      { variant_id: half, option_ids: [mild] },
    ];
    const sent = await ok(g.order(items, 2 * 33000 + 18000));
    expect(sent.visit.orders[0]).toMatchObject({
      total_paise: 84000,
      items: [
        { name: 'Biryani', size: 'Full', quantity: 2, options: ['Extra hot'], instructions: 'No onion' },
        { name: 'Biryani', size: 'Half', options: ['Mild'] },
      ],
    });
  });

  it('what is on the menu', async () => {
    const r = await openRestaurant();
    const g = await r.scan('1');
    const path = `/branches/${r.branchId}/menu-items/${r.paneerId}/availability`;
    await ok(r.owner.put(path, { state: 'sold_out_today' }));
    const refused = await g.order([g.paneer], 28000);
    expect(refused.code).toBe('ITEM_UNAVAILABLE');
    expect(refused.body.error).toMatchObject({
      message: 'No longer available: Paneer Tikka.',
      details: { variant_ids: [g.paneer.variant_id] },
    });
    const menu = await ok(g.phone.get('/public/menu'));
    expect(menu.categories[0].dishes.find((d: { name: string }) => d.name === 'Paneer Tikka').available).toBe(false);
    expect((await r.table('1')).status).toBe('available'); // a refused order opens no visit
  });

  it('when a category is served, also past midnight', () => {
    const bar = { serve_from: '22:00', serve_until: '02:00' };
    expect(['21:59', '22:00', '01:59', '02:00'].map((t) => isServed(bar, t))).toEqual([false, true, true, false]);
    const lunch = { serve_from: '12:00', serve_until: '15:00' };
    expect(['11:59', '12:00', '15:00'].map((t) => isServed(lunch, t))).toEqual([false, true, false]);
  });

  it('that an order keeps its price when the menu changes', async () => {
    const r = await openRestaurant({ approval_mode: 'auto' });
    const g = await r.scan('1');
    await ok(g.order([g.paneer], 28000));
    const { dishes } = await ok(r.owner.get(`/menu?branch_id=${r.branchId}`));
    const old = dishes.find((d: { id: string }) => d.id === r.paneerId);
    const variants = [{ ...old.variants[0], price_paise: 31000 }];
    const changed = { ...dish(r.mains, 'Paneer Royal', { variants }), version: old.version };
    await ok(r.owner.put(`/menu/items/${r.paneerId}`, changed));
    expect((await visitOf(g.phone)).orders[0]).toMatchObject({ total_paise: 28000, items: [{ name: 'Paneer Tikka' }] });
    expect((await g.order([g.paneer], 28000, { confirm_repeat: true })).code).toBe('PRICE_CHANGED');
  });
});

describe('who accepts', () => {
  it('asks staff about a large order even when the table is known', async () => {
    const r = await openRestaurant({ approval_mode: 'auto', max_order_paise: 50000 });
    const g = await r.scan('1');
    const small = await ok(g.order([g.paneer], 28000));
    const large = await ok(g.order([{ ...g.paneer, quantity: 2 }], 56000));
    expect([small, large].map((s) => s.visit.orders.at(-1).status)).toEqual(['confirmed', 'pending_approval']);
  });

  it('asks about every order when the restaurant wants that', async () => {
    const r = await openRestaurant({ approval_mode: 'approve_all' });
    const g = await r.scan('1');
    await ok(g.order([g.paneer], 28000));
    await r.approve();
    const second = await ok(g.order([{ ...g.paneer, quantity: 2 }], 56000));
    expect(second.visit.orders.at(-1).status).toBe('pending_approval');
  });

  it('lets two waiters accept the same order, but not undo a colleague', async () => {
    const r = await openRestaurant();
    const g = await r.scan('1');
    const { order_id } = await ok(g.order([g.paneer], 28000));
    const taps = await Promise.all([1, 2, 3].map(() => r.owner.post('/orders/approve', { order_ids: [order_id] })));
    expect(taps.map((t) => t.status)).toEqual([204, 204, 204]);
    const late = await r.owner.post(`/orders/${order_id}/reject`, { reason: 'Sold out' });
    expect(late).toMatchObject({ code: 'ORDER_DECIDED', status: 409 });
    expect(late.body.error.message).toContain('already accepted order 1');
  });

  it('frees the table when the only order is rejected, and says why', async () => {
    const r = await openRestaurant();
    const g = await r.scan('1');
    await ok(r.owner.put(`/tables/${(await r.table('1')).id}/manual-status`, { status: 'reserved' }));
    const { order_id } = await ok(g.order([g.paneer], 28000));
    expect((await r.table('1')).status).toBe('occupied');
    expect((await r.owner.post(`/orders/${order_id}/reject`, { reason: ' ' })).status).toBe(400);
    await ok(r.owner.post(`/orders/${order_id}/reject`, { reason: 'Nobody at this table' }));
    expect(await r.table('1')).toMatchObject({ status: 'reserved', session: null });
    expect(await visitOf(g.phone)).toMatchObject({
      status: null,
      orders: [{ status: 'rejected', status_reason: 'Nobody at this table' }],
    });
    const { entries } = await ok(r.owner.get('/audit-logs?limit=1'));
    expect(entries[0]).toMatchObject({ action: 'order.rejected', reason: 'Nobody at this table' });
    expect((await r.owner.post('/orders/approve', { order_ids: [order_id] })).code).toBe('ORDER_DECIDED');
    expect((await g.order([g.paneer], 28000)).status).toBe(200); // the phone may try again
  });

  it('needs the permission', async () => {
    const r = await openRestaurant();
    const g = await r.scan('1');
    const { order_id } = await ok(g.order([g.paneer], 28000));
    const kitchen = (await r.enrol('Kitchen', 'kds')).client;
    await ok(kitchen.post('/device/pin-login', { staff_id: await r.addWithPin('kitchen'), pin: '4821' }));
    expect((await kitchen.post('/orders/approve', { order_ids: [order_id] })).status).toBe(403);
    expect((await ok(kitchen.get(r.qrPath))).codes).toBeNull();
  });
});

describe('limits', () => {
  it('stops one phone after five orders in ten minutes, and a table after twenty', async () => {
    const r = await openRestaurant();
    const g = await r.scan('1');
    const order = (guest: typeof g) => guest.order([guest.paneer], 28000, { confirm_repeat: true });
    for (let i = 0; i < 5; i++) expect((await order(g)).status).toBe(200);
    expect(await order(g)).toMatchObject({ status: 429, code: 'TOO_MANY_ORDERS' });
    for (let i = 0; i < 3; i++) {
      const friend = await r.scan('1');
      for (let n = 0; n < 5; n++) expect((await order(friend)).status).toBe(200);
    }
    expect((await order(await r.scan('1'))).code).toBe('TOO_MANY_ORDERS');
    expect((await order(await r.scan('2'))).status).toBe(200);
  });
});

describe('the next party', () => {
  it('sees nothing of the one before', async () => {
    const r = await openRestaurant();
    const g = await r.scan('1');
    await ok(g.order([g.paneer], 28000));
    const { session } = await r.table('1');
    expect((await r.owner.post(`/sessions/${session?.id}/close`)).code).toBe('ORDERS_WAITING');
    await r.approve();
    await ok(g.phone.post('/public/service-requests', { kind: 'request_bill' }));
    await ok(r.owner.post(`/sessions/${session?.id}/close`, { unpaid_reason: 'Not billed in this test' }));
    expect(await r.table('1')).toMatchObject({ status: 'available', requests: [] });

    expect((await visitOf(g.phone)).status).toBe('closed');
    expect((await g.order([{ ...g.paneer, quantity: 2 }], 56000)).code).toBe('SESSION_CLOSED');
    const next = await r.scan('1');
    expect(next.home.visit).toMatchObject({ status: null, orders: [], total_paise: 0 });
    const back = await r.scan('1', g.phone); // the same phone scans again: a new visit
    expect(back.home.visit).toMatchObject({ status: null, orders: [] });
    expect((await back.order([back.paneer], 28000)).status).toBe(200);
  });

  it('does not show a table to a phone that has not ordered', async () => {
    const r = await openRestaurant();
    const g = await r.scan('1');
    await ok(g.order([g.paneer], 28000));
    const curious = await r.scan('1');
    expect(curious.home.visit).toMatchObject({ status: null, orders: [], total_paise: 0 });
    const bill = await curious.phone.post('/public/service-requests', { kind: 'request_bill' });
    expect(bill.code).toBe('NOTHING_ORDERED');
  });

  it('keeps the same guest when the page is loaded again', async () => {
    const r = await openRestaurant();
    const g = await r.scan('1');
    await ok(g.order([g.paneer], 28000));
    expect((await r.scan('1', g.phone)).home.visit.orders).toHaveLength(1);
    expect((await r.scan('2', g.phone)).home.visit.orders).toHaveLength(0);
  });

  it('never gets an order that raced with closing the table', async () => {
    const r = await openRestaurant({ approval_mode: 'auto' });
    for (let round = 0; round < 5; round++) {
      const g = await r.scan('2');
      await ok(g.order([g.paneer], 28000));
      const id = (await r.table('2')).session?.id;
      const [order, close] = await Promise.all([
        g.order([{ ...g.paneer, quantity: 2 }], 56000),
        r.owner.post(`/sessions/${id}/close`, { unpaid_reason: 'Not billed in this test' }),
      ]);
      expect(close.status).toBe(204);
      expect([200, 409]).toContain(order.status);
      expect((await r.table('2')).status).toBe('available');
      const { rows } = await db.query(
        `select sum(i.quantity)::int as dishes from app.orders o join app.order_items i on i.order_id = o.id
         where o.table_session_id = $1`,
        [id],
      );
      expect(rows[0].dishes).toBe(order.status === 200 ? 3 : 1);
    }
  });
});

describe('when guests can order', () => {
  it('only while a till or waiter phone is connected', async () => {
    const r = await openRestaurant();
    const g = await r.scan('1');
    await db.query(`update app.devices set last_seen_at = now() - interval '2 minutes' where branch_id = $1`, [
      r.branchId,
    ]);
    await r.enrol('Kitchen', 'kds');
    expect((await r.qr()).state).toBe('offline');
    expect((await visitOf(g.phone)).can_order).toBe(false);
    expect((await g.order([g.paneer], 28000)).code).toBe('ORDERING_CLOSED');
    expect((await g.phone.post('/public/service-requests', { kind: 'call_waiter' })).code).toBe('ORDERING_CLOSED');
    await ok(r.till.client.post('/device/heartbeat'));
    expect((await r.qr()).state).toBe('open');
    expect((await g.order([g.paneer], 28000)).status).toBe(200);
  });

  it('not while it is paused, switched off or missing from the plan', async () => {
    const r = await openRestaurant();
    const g = await r.scan('1');
    await ok(r.owner.put(r.qrPath, { pause_minutes: 30 }));
    expect(await r.qr()).toMatchObject({ state: 'paused', paused_until: expect.any(String) });
    expect((await g.order([g.paneer], 28000)).code).toBe('ORDERING_CLOSED');
    await ok(r.owner.put(r.qrPath, { pause_minutes: 0 }));
    expect((await r.qr()).state).toBe('open');
    await ok(r.owner.put(r.qrPath, { enabled: false }));
    expect((await r.qr()).state).toBe('off');
    expect((await r.scan('1')).home).toMatchObject({ visit: { can_order: false }, menu: { categories: [{}] } });
    await db.query(`update app.subscriptions set status = 'restricted' where restaurant_id = $1`, [r.me.restaurant.id]);
    expect((await r.qr()).state).toBe('plan');
    expect((await r.owner.put(r.qrPath, { enabled: true })).code).toBe('NOT_IN_PLAN');
  });

  it('not with a replaced code, a removed table or a suspended restaurant', async () => {
    const r = await openRestaurant();
    const [one, two, three] = [await r.scan('1'), await r.scan('2'), await r.scan('3')];
    const old = await r.tokenOf('1');
    await ok(r.owner.post(`/tables/${(await r.table('1')).id}/qr-code/rotate`));
    expect(await r.tokenOf('1')).not.toBe(old);
    expect((await server.phone().post(`/public/qr/${old}/join`)).code).toBe('CODE_NOT_VALID');
    expect((await one.order([one.paneer], 28000)).code).toBe('SCAN_AGAIN');
    await ok(r.owner.delete(`/tables/${(await r.table('2')).id}`));
    expect((await two.order([two.paneer], 28000)).code).toBe('SCAN_AGAIN');
    await db.query(`update app.restaurants set status = 'suspended' where id = $1`, [r.me.restaurant.id]);
    expect((await three.order([three.paneer], 28000)).code).toBe('SCAN_AGAIN');
  });
});

describe('calling a waiter', () => {
  it('works before ordering, once, however often the button is tapped', async () => {
    const r = await openRestaurant();
    const g = await r.scan('1');
    const call = () => g.phone.post('/public/service-requests', { kind: 'call_waiter' });
    await Promise.all([call(), call(), call()]);
    expect((await visitOf(g.phone)).requests).toEqual(['call_waiter']);
    const [request, ...rest] = (await r.inbox()).requests;
    expect(request).toMatchObject({ table: '1', kind: 'call_waiter' });
    expect(rest).toEqual([]);
    expect((await r.table('1')).requests).toHaveLength(1);
    // A locked till learns that somebody waits, and nothing else.
    expect(await ok(r.till.client.post('/device/heartbeat'))).toEqual({ waiting: 1 });
    await ok(r.owner.post(`/service-requests/${request?.id}/resolve`));
    await ok(r.owner.post(`/service-requests/${request?.id}/resolve`));
    expect((await visitOf(g.phone)).requests).toEqual([]);
    expect(await ok(r.till.client.post('/device/heartbeat'))).toEqual({ waiting: 0 });
  });
});

describe('what a guest can reach', () => {
  it('is only the guest part of the API', async () => {
    const r = await openRestaurant();
    const g = await r.scan('1');
    for (const path of ['/auth/me', '/staff', r.qrPath, `/branches/${r.branchId}/orders`]) {
      expect((await g.phone.get(path)).status, path).toBe(401);
    }
    // Not even with an owner's cookies: the guest site may not change anything as staff.
    const mixed = server.phone();
    mixed.cookies = { ...r.owner.cookies };
    expect((await mixed.put(r.qrPath, { enabled: false })).code).toBe('ORIGIN_NOT_ALLOWED');
    g.phone.origin = ORIGIN;
    expect((await g.order([g.paneer], 28000)).code).toBe('ORIGIN_NOT_ALLOWED');
    expect((await server.phone().get('/public/session')).code).toBe('SCAN_AGAIN');
    expect((await server.phone().post('/public/qr/nonsense/join')).status).toBe(400);
  });

  it('contains no internal details', async () => {
    const r = await openRestaurant();
    const { home } = await r.scan('1');
    expect(JSON.stringify(home)).not.toMatch(/tax_group|short_code|station|version|restaurant_id/);
  });

  it('hears at once about its own order, and nothing about other tables', async () => {
    await server.app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(server.app.server.address() as AddressInfo).port}`;
    const r = await openRestaurant();
    const [one, two] = [await r.scan('1'), await r.scan('2')];
    const open = (g: typeof one) => listen(base, '/public/events', g.phone.cookies, { origin: GUEST_ORIGIN });
    expect((await open(one)).status).toBe(409);
    await ok(one.order([one.paneer], 28000));
    await ok(two.order([two.paneer], 28000));
    const [first, second] = [await open(one), await open(two)];
    const mine = (await r.inbox()).waiting.find((o) => o.table === '1')?.id;
    await ok(r.owner.post('/orders/approve', { order_ids: [mine] }));
    await expect.poll(() => first.changes().map((m) => m.data.type), { timeout: 2000 }).toEqual(['order.confirmed']);
    expect(second.changes()).toEqual([]);
    await Promise.all([first.stop(), second.stop()]);
  });
});
