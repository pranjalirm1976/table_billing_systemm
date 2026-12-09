// The kitchen: tickets per station, moving them along, and the print queue.
// docs/architecture/05, sections 5.2 and 5.6; 07, Phase 5.
import type { AgentJob, Inbox, KitchenBoard, KitchenTicket, Menu, Printing } from '@pos/contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Client, cart, category, dish, newRestaurant, ok, ownerSql, startApp } from './helpers.ts';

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

/** A restaurant with a tandoor and the default kitchen, a waiter phone and a kitchen screen. */
async function kitchen() {
  const r = await newRestaurant(server.client);
  const add = async (path: string, body: object) => (await ok(r.owner.post(path, body))).id as string;
  const mains = await add('/menu/categories', category('Mains'));
  const station = await ok(
    r.owner.post('/kitchen/stations', { branch_id: r.branchId, name: 'Tandoor', late_after_minutes: 10 }),
  );
  const tandoor = station.station.id as string;
  const options = [{ name: 'Extra butter', price_paise: 2000 }];
  const butter = await add('/menu/modifier-groups', { name: 'Butter', min_select: 0, max_select: 1, options });
  await add(
    '/menu/items',
    dish(mains, 'Paneer Tikka', {
      station: { branch_id: r.branchId, station_id: tandoor },
      modifier_group_ids: [butter],
    }),
  );
  await add('/menu/items', dish(mains, 'Dal Makhani'));
  await ok(r.owner.post('/tables', { branch_id: r.branchId, area_id: null, seats: 4, labels: ['1', '2', '3'] }));
  const menu: Menu = await ok(r.owner.get(`/menu?branch_id=${r.branchId}`));
  const dishes = Object.fromEntries(menu.dishes.map((d) => [d.name, d]));
  const variant = (name: string) => dishes[name]?.variants[0]?.id as string;
  const butterId = menu.modifier_groups[0]?.options[0]?.id as string;

  const phone = (await r.enrol('Waiter phone', 'waiter')).client;
  await ok(phone.post('/device/pin-login', { staff_id: await r.addWithPin('waiter'), pin: '4821' }));
  const screen = (await r.enrol('Kitchen screen', 'kds')).client;
  await ok(screen.post('/device/pin-login', { staff_id: await r.addWithPin('kitchen', '1357'), pin: '1357' }));

  const tableId = async (label: string) =>
    (await ok(r.owner.get(`/branches/${r.branchId}/floor`))).tables.find((t: { label: string }) => t.label === label)
      .id as string;
  const order = async (label: string, items: object[], by: Client = phone) =>
    ok(
      by.post('/orders', {
        client_request_id: crypto.randomUUID(),
        table_id: await tableId(label),
        session_id: null,
        guest_count: null,
        items: items.map((item) => ({ quantity: 1, option_ids: [], instructions: null, ...item })),
        taken_seconds_ago: 0,
        taken_by: null,
      }),
    );
  const board = async (stationId?: string): Promise<KitchenBoard> =>
    ok(screen.get(`/kitchen/tickets?branch_id=${r.branchId}${stationId ? `&station_id=${stationId}` : ''}`));
  const inbox = (): Promise<Inbox> => ok(phone.get(`/branches/${r.branchId}/orders`));
  const printer = async (name: string, stationId: string | null = tandoor) =>
    add('/printers', {
      branch_id: r.branchId,
      name,
      address: '192.168.1.50:9100',
      paper_mm: 80,
      station_id: stationId,
    });
  const agent = async () => (await r.enrol('Print agent', 'print_agent')).client;
  const jobs = async (client: Client, wait = 0): Promise<AgentJob[]> =>
    (await ok(client.get(`/print-agent/jobs?wait=${wait}`))).jobs;
  return { ...r, tandoor, variant, butterId, phone, screen, order, board, inbox, printer, agent, jobs };
}

const named = (tickets: KitchenTicket[], station: string) => tickets.find((t) => t.station === station);

describe('tickets', () => {
  it('splits an order by station and numbers the tickets of the day', async () => {
    const k = await kitchen();
    await k.order('1', [
      { variant_id: k.variant('Paneer Tikka'), quantity: 2, option_ids: [k.butterId], instructions: 'Less spicy' },
      { variant_id: k.variant('Dal Makhani') },
    ]);
    await k.order('2', [{ variant_id: k.variant('Dal Makhani'), quantity: 3 }]);
    const { tickets } = await k.board();
    expect(tickets.map((t) => [t.ticket_no, t.station, t.table])).toEqual([
      [1, 'Tandoor', '1'],
      [2, 'Kitchen', '1'],
      [3, 'Kitchen', '2'],
    ]);
    expect(named(tickets, 'Tandoor')?.items).toEqual([
      expect.objectContaining({
        name: 'Paneer Tikka',
        quantity: 2,
        options: ['Extra butter'],
        instructions: 'Less spicy',
        status: 'new',
      }),
    ]);
    expect((await k.board(k.tandoor)).tickets).toHaveLength(1);
  });

  it('makes no ticket for an order that waits for approval, and one when it is accepted', async () => {
    const k = await kitchen();
    await ok(k.owner.put(`/branches/${k.branchId}/qr-ordering`, { enabled: true }));
    const { codes } = await ok(k.owner.get(`/branches/${k.branchId}/qr-ordering`));
    const guest = server.phone();
    await ok(guest.post(`/public/qr/${codes[0].url.split('/t/')[1]}/join`));
    const { order_id } = await ok(
      guest.post('/public/orders', cart(28000, [{ variant_id: k.variant('Dal Makhani') }])),
    );
    expect((await k.board()).tickets).toEqual([]);
    await ok(k.phone.post('/orders/approve', { order_ids: [order_id] }));
    await ok(k.phone.post('/orders/approve', { order_ids: [order_id] })); // a colleague, a second later
    expect((await k.board()).tickets).toHaveLength(1);
    // The guest sees how far the kitchen is.
    const ticket = (await k.board()).tickets[0] as KitchenTicket;
    await ok(k.screen.post(`/kitchen/tickets/${ticket.id}/advance`, { to: 'preparing' }));
    const visit = await ok(guest.get('/public/session'));
    expect(visit.orders[0].items[0].status).toBe('preparing');
  });
});

describe('moving tickets along', () => {
  it('starts, readies and serves, each step once, and shows the slowest dish', async () => {
    const k = await kitchen();
    await k.order('1', [
      { variant_id: k.variant('Dal Makhani') },
      { variant_id: k.variant('Dal Makhani'), quantity: 2 },
    ]);
    const [ticket] = (await k.board()).tickets;
    const id = ticket?.id ?? '';
    const [first, second] = ticket?.items ?? [];

    const started = await ok(k.screen.post(`/kitchen/tickets/${id}/advance`, { to: 'preparing' }));
    expect(started.status).toBe('preparing');
    const part = await ok(k.screen.post(`/kitchen/tickets/${id}/advance`, { to: 'ready', item_ids: [first?.id] }));
    expect(part.status).toBe('preparing'); // the second dish is still cooking
    expect(part.items.map((i: { status: string }) => i.status)).toEqual(['ready', 'preparing']);
    // A tap that arrives twice, or one on an older screen, changes nothing.
    const again = await ok(k.screen.post(`/kitchen/tickets/${id}/advance`, { to: 'preparing' }));
    expect(again.items.map((i: { status: string }) => i.status)).toEqual(['ready', 'preparing']);
    await ok(k.screen.post(`/kitchen/tickets/${id}/advance`, { to: 'ready', item_ids: [second?.id] }));

    const { ready } = await k.inbox();
    expect(ready).toEqual([
      expect.objectContaining({
        id,
        table: '1',
        station: 'Kitchen',
        items: [
          { name: 'Dal Makhani', quantity: 1 },
          { name: 'Dal Makhani', quantity: 2 },
        ],
      }),
    ]);
    // The kitchen may not mark it served, and the waiter may not cook.
    expect((await k.screen.post(`/kitchen/tickets/${id}/serve`, {})).status).toBe(403);
    expect((await k.phone.post(`/kitchen/tickets/${id}/advance`, { to: 'ready' })).status).toBe(403);
    await ok(k.phone.post(`/kitchen/tickets/${id}/serve`, {}));
    expect((await k.inbox()).ready).toEqual([]);
    expect((await k.board()).tickets).toEqual([]);
    const { rows } = await db.query(
      'select preparing_at, ready_at, served_at, accepted_at from app.kitchen_tickets where id = $1',
      [id],
    );
    expect(rows[0].preparing_at).not.toBeNull();
    expect(rows[0].ready_at.getTime()).toBeGreaterThanOrEqual(rows[0].preparing_at.getTime());
    expect(rows[0].served_at).not.toBeNull();
  });

  it('goes from new to ready in one tap when the kitchen wants it so', async () => {
    const k = await kitchen();
    await ok(k.owner.put(`/branches/${k.branchId}/kitchen`, { one_tap: true }));
    await k.order('1', [{ variant_id: k.variant('Dal Makhani') }]);
    const board = await k.board();
    expect(board.one_tap).toBe(true);
    const done = await ok(k.screen.post(`/kitchen/tickets/${board.tickets[0]?.id}/advance`, { to: 'ready' }));
    expect(done.status).toBe('ready');
  });

  it('takes back a mistaken tap within a minute, and says so in the log', async () => {
    const k = await kitchen();
    await k.order('1', [{ variant_id: k.variant('Dal Makhani') }]);
    const id = (await k.board()).tickets[0]?.id ?? '';
    const done = await ok(k.screen.post(`/kitchen/tickets/${id}/advance`, { to: 'ready' }));
    expect(Date.parse(done.undo_until)).toBeGreaterThan(Date.now() + 50_000);
    const back = await ok(k.screen.post(`/kitchen/tickets/${id}/undo`));
    expect(back).toMatchObject({ status: 'new', undo_until: null });
    expect((await k.screen.post(`/kitchen/tickets/${id}/undo`)).code).toBe('UNDO_EXPIRED');
    const { rows } = await db.query("select 1 from app.audit_logs where action = 'ticket.undone' and entity_id = $1", [
      id,
    ]);
    expect(rows).toHaveLength(1);

    await ok(k.screen.post(`/kitchen/tickets/${id}/advance`, { to: 'preparing' }));
    await db.query(
      `update app.kitchen_tickets set undo = jsonb_set(undo, '{at}', to_jsonb(now() - interval '61 seconds'))
       where id = $1`,
      [id],
    );
    expect((await k.screen.post(`/kitchen/tickets/${id}/undo`)).code).toBe('UNDO_EXPIRED');
  });
});

describe('dishes taken back', () => {
  it('shows on the ticket, and prints a slip only where the ticket went to paper', async () => {
    const k = await kitchen();
    await k.printer('Tandoor printer');
    await k.order('1', [
      { variant_id: k.variant('Paneer Tikka'), quantity: 2 },
      { variant_id: k.variant('Dal Makhani') },
    ]);
    const { tickets } = await k.board();
    const tikka = named(tickets, 'Tandoor')?.items[0];
    const dal = named(tickets, 'Kitchen')?.items[0];
    await ok(k.phone.post(`/order-items/${tikka?.id}/cancel`, { quantity: 1, reason: 'Ordered by mistake' }));
    await ok(k.phone.post(`/order-items/${dal?.id}/cancel`, { quantity: 1, reason: 'Ordered by mistake' }));

    const after = (await k.board()).tickets;
    expect(named(after, 'Tandoor')?.items[0]).toMatchObject({ quantity: 1, cancelled_quantity: 1 });
    expect(named(after, 'Kitchen')).toBeUndefined(); // nothing left to cook there
    const { rows } = await db.query(
      `select kind, payload from app.print_jobs where restaurant_id = $1 order by created_at`,
      [k.me.restaurant.id],
    );
    expect(rows.map((r) => r.kind)).toEqual(['kot', 'kot_cancel']);
    expect(JSON.stringify(rows[1].payload)).toContain('1 x Paneer Tikka');
  });

  it('lets the cook say a dish cannot be made, and marks it sold out', async () => {
    const k = await kitchen();
    await k.order('1', [{ variant_id: k.variant('Dal Makhani'), quantity: 2 }]);
    // Started already: a waiter would need a manager, the cook does not.
    const ticket = (await k.board()).tickets[0];
    await ok(k.screen.post(`/kitchen/tickets/${ticket?.id}/advance`, { to: 'preparing' }));
    await ok(k.screen.post(`/kitchen/order-items/${ticket?.items[0]?.id}/cannot-make`, { sold_out: true }));
    expect((await k.board()).tickets).toEqual([]);
    const menu: Menu = await ok(k.owner.get(`/menu?branch_id=${k.branchId}`));
    expect(menu.dishes.find((d) => d.name === 'Dal Makhani')?.sold_out?.until).toBeTruthy();
    const { rows } = await db.query(
      `select c.reason, c.prep_status_at_cancel, o.status from app.order_item_cancellations c
       join app.order_items i on i.id = c.order_item_id join app.orders o on o.id = i.order_id
       where c.restaurant_id = $1`,
      [k.me.restaurant.id],
    );
    expect(rows).toEqual([{ reason: 'The dish has run out', prep_status_at_cancel: 'preparing', status: 'cancelled' }]);
  });
});

describe('the print queue', () => {
  it('hands each job to one agent, once, and keeps what went wrong', async () => {
    const k = await kitchen();
    const printerId = await k.printer('Tandoor printer');
    const [one, two] = [await k.agent(), await k.agent()];
    await k.order('1', [{ variant_id: k.variant('Paneer Tikka') }]);
    await k.order('2', [{ variant_id: k.variant('Paneer Tikka') }]);

    const [a, b] = await Promise.all([k.jobs(one), k.jobs(two)]);
    const all = [...a, ...b];
    expect(all).toHaveLength(2);
    expect(new Set(all.map((j) => j.id)).size).toBe(2);
    const first = all[0] as AgentJob;
    expect(first).toMatchObject({ address: '192.168.1.50:9100', paper_mm: 80, duplicate: false });
    expect(JSON.stringify(first.lines)).toContain('1 x Paneer Tikka');
    expect(await k.jobs(one)).toEqual([]);

    const [printed, failed] = all;
    await ok(one.post(`/print-agent/jobs/${printed?.id}/result`, { ok: true }));
    await ok(one.post(`/print-agent/jobs/${printed?.id}/result`, { ok: false, error: 'late repeat' }));
    await ok(two.post(`/print-agent/jobs/${failed?.id}/result`, { ok: false, error: 'Out of paper' }));
    const printing: Printing = await ok(k.phone.get(`/printers?branch_id=${k.branchId}`));
    expect(printing.printers[0]).toMatchObject({ waiting: 0, failed: 1, last_error: 'Out of paper' });
    expect(printing.agents).toHaveLength(2);
    expect(printing.agents[0]?.last_seen_at).not.toBeNull();

    // New paper: the waiter taps "Print again" and it goes out once more.
    await ok(k.phone.post(`/printers/${printerId}/retry`));
    expect((await k.jobs(one)).map((j) => j.id)).toEqual([failed?.id]);
  });

  it('sends a job again as a duplicate when its agent went quiet', async () => {
    const k = await kitchen();
    await k.printer('Tandoor printer');
    const agent = await k.agent();
    await k.order('1', [{ variant_id: k.variant('Paneer Tikka') }]);
    const [job] = await k.jobs(agent);
    // The agent restarted before it could say whether it printed.
    await db.query(`update app.print_jobs set sent_at = now() - interval '61 seconds' where id = $1`, [job?.id]);
    const [again] = await k.jobs(agent);
    expect(again).toMatchObject({ id: job?.id, duplicate: true });
  });

  it('prints a copy on request, marked as one', async () => {
    const k = await kitchen();
    await k.order('1', [{ variant_id: k.variant('Paneer Tikka') }]);
    const ticket = (await k.board()).tickets[0];
    expect((await k.screen.post(`/kitchen/tickets/${ticket?.id}/print`)).code).toBe('NO_PRINTER');
    await k.printer('Tandoor printer');
    await ok(k.screen.post(`/kitchen/tickets/${ticket?.id}/print`));
    await ok(k.screen.post(`/kitchen/tickets/${ticket?.id}/print`));
    const agent = await k.agent();
    expect((await k.jobs(agent)).map((j) => j.duplicate)).toEqual([false, true]);
  });

  it('wakes a waiting agent as soon as there is something to print', async () => {
    const k = await kitchen();
    await k.printer('Tandoor printer');
    const agent = await k.agent();
    const started = Date.now();
    const waiting = k.jobs(agent, 20);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await k.order('1', [{ variant_id: k.variant('Paneer Tikka') }]);
    expect(await waiting).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('is only for print agents', async () => {
    const k = await kitchen();
    expect((await server.client().get('/print-agent/jobs')).status).toBe(401);
    expect((await k.screen.get('/print-agent/jobs')).code).toBe('NOT_A_PRINT_AGENT');
    // And the other way round: an agent's key is no till, so nobody signs in on it.
    const agent = await k.agent();
    expect((await agent.get('/device')).code).toBe('NOT_A_STAFF_DEVICE');
    const pin = await agent.post('/device/pin-login', { staff_id: await k.addWithPin('waiter'), pin: '4821' });
    expect(pin.code).toBe('NOT_A_STAFF_DEVICE');
  });
});
