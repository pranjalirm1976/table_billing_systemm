// The tests that must never be skipped: one restaurant cannot reach another's data.
import { PERMISSIONS } from '@pos/contracts';
import { sql } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '../src/db/index.ts';
import { cart, category, dish, newRestaurant, ok, ownerSql, PASSWORD, startApp } from './helpers.ts';

let server: Awaited<ReturnType<typeof startApp>>;
let db: pg.Pool;
let a: Awaited<ReturnType<typeof newRestaurant>>;
let b: Awaited<ReturnType<typeof newRestaurant>>;
const inB: Record<string, string> = {};

beforeAll(async () => {
  server = await startApp();
  db = ownerSql();
  a = await newRestaurant(server.client, 'Restaurant A');
  b = await newRestaurant(server.client, 'Restaurant B');
  inB.staff = await b.addWithPin('waiter');
  inB.devices = (await b.enrol()).id;
  inB.branches = b.branchId;
  inB['tax-registrations'] = b.me.branches[0]?.tax_registration_id ?? '';

  const add = async (path: string, body: object) => (await ok(b.owner.post(path, body))).id as string;
  inB['menu/categories'] = await add('/menu/categories', category('Secret curries'));
  const choice = { name: 'Secret sauce', min_select: 0, max_select: 1, options: [{ name: 'Hot', price_paise: 100 }] };
  inB['menu/modifier-groups'] = await add('/menu/modifier-groups', choice);
  inB['menu/items'] = await add(
    '/menu/items',
    dish(inB['menu/categories'], 'Secret dish', { modifier_group_ids: [inB['menu/modifier-groups']] }),
  );
  await ok(
    b.owner.put(`/branches/${b.branchId}/menu-items/${inB['menu/items']}/availability`, { state: 'sold_out_today' }),
  );
  const rate = { kind: 'gst', rate_bps: 500, effective_from: '2026-04-01' };
  inB['tax-groups'] = (await ok(b.owner.post('/tax-groups', { name: 'Secret tax', hsn_sac: null, rate }))).tax_group.id;
  const registration = { scheme: 'regular', gstin: '27AAPFU0939F1ZV', legal_name: 'B Foods', state_code: '27' };
  await ok(b.owner.put(`/tax-registrations/${inB['tax-registrations']}`, registration));
  const { stations } = await ok(b.owner.get(`/kitchen/stations?branch_id=${b.branchId}`));
  inB['kitchen/stations'] = stations[0].id;
  inB.areas = (await ok(b.owner.post('/areas', { branch_id: b.branchId, name: 'Secret terrace' }))).area.id;
  await ok(b.owner.post('/tables', { branch_id: b.branchId, area_id: inB.areas, seats: 4, labels: ['S1'] }));
  inB.tables = (await ok(b.owner.get(`/branches/${b.branchId}/floor`))).tables[0].id;
  inB.sessions = (await ok(b.owner.post(`/tables/${inB.tables}/sessions`, { guest_count: 2 }))).session.id;

  // A guest of B orders and calls the waiter.
  const availability = `/branches/${b.branchId}/menu-items/${inB['menu/items']}/availability`;
  await ok(b.owner.put(`/branches/${b.branchId}/qr-ordering`, { enabled: true }));
  await ok(b.owner.put(availability, { state: 'available' }));
  const { codes } = await ok(b.owner.get(`/branches/${b.branchId}/qr-ordering`));
  const guest = server.phone();
  const { menu } = await ok(guest.post(`/public/qr/${codes[0].url.split('/t/')[1]}/join`));
  const secret = menu.categories[0].dishes[0];
  inB.variant = secret.variants[0].id;
  const order = cart(28100, [{ variant_id: inB.variant, option_ids: [secret.choices[0].options[0].id] }]);
  inB.orders = (await ok(guest.post('/public/orders', order))).order_id;
  await ok(guest.post('/public/service-requests', { kind: 'call_waiter' }));
  inB['order-items'] = (
    await db.query('select id from app.order_items where restaurant_id = $1 limit 1', [b.me.restaurant.id])
  ).rows[0].id;
  inB['service-requests'] = (await ok(b.owner.get(`/branches/${b.branchId}/orders`))).requests[0].id;
  // Its kitchen prints: a printer, an accepted order, a ticket and a job.
  const printer = { branch_id: b.branchId, name: 'Secret printer', address: '10.0.0.9', paper_mm: 80 };
  inB.printers = (await ok(b.owner.post('/printers', { ...printer, station_id: inB['kitchen/stations'] }))).id;
  await ok(b.owner.post('/orders/approve', { order_ids: [inB.orders] }));
  inB['kitchen/tickets'] = (
    await db.query('select id from app.kitchen_tickets where restaurant_id = $1', [b.me.restaurant.id])
  ).rows[0].id;
  inB['kitchen/order-items'] = inB['order-items'] ?? '';
  inB['print-agent/jobs'] = (
    await db.query('select id from app.print_jobs where restaurant_id = $1', [b.me.restaurant.id])
  ).rows[0].id;
  await ok(b.owner.put(availability, { state: 'sold_out_today' }));
  // Its bill, with a payment on it.
  const discount = { kind: 'percent', value: 1000, reason: 'Secret guest' };
  const preview = await ok(b.owner.post(`/sessions/${inB.sessions}/bill-preview`, { discount }));
  inB.bills = (
    await ok(b.owner.post(`/sessions/${inB.sessions}/bills`, { discount, expected_total_paise: preview.total_paise }))
  ).bills[0].id;
  const upi = { id: crypto.randomUUID(), method: 'upi', amount_paise: 100, reference: 'B' };
  inB.payments = (await ok(b.owner.post(`/bills/${inB.bills}/payments`, upi))).bill.payments[0].id;

  // B also gets a row in every table the API does not write yet.
  const id = b.me.restaurant.id;
  await db.query(
    `insert into app.order_item_cancellations
       (restaurant_id, order_item_id, quantity, prep_status_at_cancel, reason, cancelled_by_staff_id)
     select $1, id, 1, 'new', 'Test', $2 from app.order_items where restaurant_id = $1`,
    [id, inB.staff],
  );
  await db.query(`insert into app.support_tickets (restaurant_id, subject) values ($1, 'Help')`, [id]);
  await db.query(
    `insert into app.support_messages (restaurant_id, ticket_id, from_platform, author_name, body)
     select $1, id, false, 'B', 'Hello' from app.support_tickets where restaurant_id = $1`,
    [id],
  );
  await db.query(
    `insert into app.support_access_grants (restaurant_id, granted_by_staff_id, reason, expires_at)
     values ($1, $2, 'Help', now() + interval '1 hour')`,
    [id, inB.staff],
  );
  await db.query(
    `insert into app.subscription_payments
       (restaurant_id, subscription_id, amount_paise, status, period_start, period_end)
     select $1, id, 100, 'succeeded', now(), now() from app.subscriptions where restaurant_id = $1`,
    [id],
  );
  await db.query(`insert into app.platform_usage_daily (restaurant_id, usage_date) values ($1, current_date)`, [id]);
  await db.query(`select app.build_day($1, current_date - 3)`, [b.branchId]);
  await db.query(
    `insert into app.feedback (restaurant_id, branch_id, table_session_id, guest_session_id, rating, comment)
     select $1, $2, $3, id, 2, 'Secret complaint' from app.guest_sessions where restaurant_id = $1 limit 1`,
    [id, b.branchId, inB.sessions],
  );
  inB.reports = 'sales';
  inB['support/tickets'] = (
    await ok(b.owner.post('/support/tickets', { subject: 'Secret ticket', body: 'Secret trouble' }))
  ).ticket.id;
  inB['support/access'] = (await ok(b.owner.get('/support/access'))).access[0].id;
  await db.query(
    `insert into app.reminders (restaurant_id, subscription_id, kind, period_end, to_email, subject, body)
     select $1, id, 'expiry_7', current_period_end, 'b@example.test', 'Secret', 'Secret'
     from app.subscriptions where restaurant_id = $1`,
    [id],
  );
  inB.shifts = (
    await db.query(
      `insert into app.cash_shifts (restaurant_id, branch_id, device_id, opened_by_staff_id, opening_float_paise)
       values ($1, $2, $3, $4, 0) returning id`,
      [id, b.branchId, inB.devices, inB.staff],
    )
  ).rows[0].id;
  await db.query(
    `insert into app.cash_movements (restaurant_id, shift_id, amount_paise, reason, staff_id) values ($1, $2, 100, 'Change', $3)`,
    [id, inB.shifts, inB.staff],
  );
  await db.query(`insert into app.customers (restaurant_id, phone, name) values ($1, '+919800000000', 'B guest')`, [
    id,
  ]);
  await db.query(`insert into app.discounts (restaurant_id, name, kind, value) values ($1, 'Staff', 'percent', 1000)`, [
    id,
  ]);
  await db.query(
    `insert into app.payment_accounts (restaurant_id, provider, key_id, secret_ciphertext, webhook_secret_ciphertext, webhook_path_token)
     values ($1, 'razorpay', 'rzp_test_b', decode('00', 'hex'), decode('00', 'hex'), $2)`,
    [id, crypto.randomUUID()],
  );
  inB['payment-accounts'] = (
    await db.query('select id from app.payment_accounts where restaurant_id = $1', [id])
  ).rows[0].id;
  await db.query(
    `insert into app.payment_webhook_events (restaurant_id, payment_account_id, provider_event_id, event_type, payload)
     select $1, id, 'evt_b', 'payment.captured', '{}' from app.payment_accounts where restaurant_id = $1`,
    [id],
  );
  const series = (
    await db.query(
      `insert into app.invoice_series (restaurant_id, tax_registration_id, branch_id, doc_type, prefix, financial_year)
       values ($1, $2, $3, 'credit_note', 'C1', '2627') returning id`,
      [id, inB['tax-registrations'], b.branchId],
    )
  ).rows[0].id;
  await db.query(
    `insert into app.credit_notes (id, restaurant_id, branch_id, bill_id, series_id, doc_seq, doc_number, reason,
       taxable_paise, tax_paise, total_paise, taxes, business_date, issued_by_staff_id)
     values (gen_random_uuid(), $1, $2, $3, $4, 1, 'C1/2627/000001', 'Test', 100, 0, 100, '[]', current_date, $5)`,
    [id, b.branchId, inB.bills, series, inB.staff],
  );
  await db.query(
    `insert into app.credit_note_items (restaurant_id, credit_note_id, bill_item_id, quantity, taxable_paise)
     select $1, c.id, i.id, 1, 100 from app.credit_notes c join app.bill_items i on i.bill_id = c.bill_id
     where c.restaurant_id = $1`,
    [id],
  );
  await db.query(
    `insert into app.refunds (id, restaurant_id, branch_id, payment_id, credit_note_id, amount_paise, method, status,
       reason, requested_by_staff_id, approved_by_staff_id, idempotency_key, business_date)
     select gen_random_uuid(), $1, $2, p.id, c.id, 100, 'upi', 'succeeded', 'Test', $3, $3, gen_random_uuid(), current_date
     from app.payments p, app.credit_notes c where p.restaurant_id = $1 and c.restaurant_id = $1`,
    [id, b.branchId, inB.staff],
  );
});
afterAll(async () => {
  await db.end();
  await server.stop();
});

const tenantTables = async () =>
  (
    await db.query<{ name: string; tenant_column: string }>(
      `select c.relname as name, case c.relname when 'restaurants' then 'id' else 'restaurant_id' end as tenant_column
       from pg_class c
       where c.relnamespace = 'app'::regnamespace and c.relkind in ('r', 'p')
         and (c.relname = 'restaurants' or exists (
           select 1 from pg_attribute where attrelid = c.oid and attname = 'restaurant_id' and not attisdropped))`,
    )
  ).rows;

describe('database structure', () => {
  const none = async (query: string) => expect((await db.query(query)).rows).toEqual([]);

  it('protects every table with row level security', () =>
    none(`select relname from pg_class
          where relnamespace = 'app'::regnamespace and relkind in ('r', 'p') and not relrowsecurity`));

  it('gives every view the rights of its caller', () =>
    none(`select relname from pg_class
          where relnamespace = 'app'::regnamespace and relkind in ('v', 'm')
            and not coalesce(reloptions @> array['security_invoker=true'], false)`));

  it('includes the restaurant in every foreign key between restaurant tables', () =>
    none(`select conrelid::regclass::text, conname from pg_constraint c
          where contype = 'f' and connamespace = 'app'::regnamespace and cardinality(conkey) = 1
            and exists (select 1 from pg_attribute where attrelid = c.confrelid and attname = 'restaurant_id')`));

  it('locks down functions that bypass row level security', () =>
    none(`select proname from pg_proc where pronamespace = 'app'::regnamespace and prosecdef
            and (proconfig is null or not proconfig @> array['search_path=""']
                 or has_function_privilege('public', oid, 'execute'))`));

  it('lets no application role bypass the rules', () =>
    none(`select rolname from pg_roles where rolname like 'app\\_%' and (rolbypassrls or rolsuper)`));

  it('knows the same permissions as the code', async () => {
    const { rows } = await db.query('select key from app.permissions');
    expect(rows.map((r) => r.key).sort()).toEqual([...PERMISSIONS].sort());
  });
});

describe('restaurant A against the data of B', () => {
  it('reads nothing from any table', async () => {
    for (const { name, tenant_column } of await tenantTables()) {
      const exists = await db.query(`select 1 from app.${name} where ${tenant_column} = $1 limit 1`, [
        b.me.restaurant.id,
      ]);
      expect(exists.rowCount, `the test needs a row of B in ${name}`).toBe(1);
      const seen = await withTenant(server.deps.db, a.me.restaurant.id, (tx) =>
        sql`select 1 from ${sql.table(`app.${name}`)}
            where ${sql.ref(tenant_column)} = ${b.me.restaurant.id}`.execute(tx),
      );
      expect(seen.rows, name).toEqual([]);
    }
  });

  it('reads nothing without a tenant', async () => {
    for (const { name } of await tenantTables()) {
      const seen = await sql`select 1 from ${sql.table(`app.${name}`)} limit 1`.execute(server.deps.db);
      expect(seen.rows, name).toEqual([]);
    }
  });

  it('cannot write into B, or link its own rows to B', async () => {
    const insert = (restaurant: string, branch: string) =>
      withTenant(server.deps.db, a.me.restaurant.id, (tx) =>
        sql`insert into app.branch_counters (restaurant_id, branch_id, business_date, kind, value)
            values (${restaurant}, ${branch}, '2030-01-01', 'order', 1)`.execute(tx),
      );
    await expect(insert(b.me.restaurant.id, b.branchId)).rejects.toThrow('row-level security');
    await expect(insert(a.me.restaurant.id, b.branchId)).rejects.toThrow('foreign key');
  });

  it('gets "not found" from every endpoint that takes an id', async () => {
    const aCategory = (await ok(a.owner.post('/menu/categories', category('Mine')))).id;
    const bodies: Record<string, object> = {
      'PATCH /v1/staff/:id': { display_name: 'Taken over' },
      'PUT /v1/staff/:id/pin': { pin: '4821' },
      'PATCH /v1/branches/:id': { name: 'Taken over' },
      'PUT /v1/tax-registrations/:id': { scheme: 'unregistered', gstin: null, legal_name: 'X', state_code: '27' },
      'PUT /v1/menu/categories/:id': category('Taken over'),
      'PUT /v1/menu/categories/:id/station': { branch_id: a.branchId, station_id: null },
      'PUT /v1/menu/items/:id': { ...dish(aCategory, 'Taken over'), version: 1 },
      'PUT /v1/menu/modifier-groups/:id': {
        name: 'Taken over',
        min_select: 0,
        max_select: 1,
        options: [{ name: 'X', price_paise: 0 }],
        version: 1,
      },
      'PUT /v1/branches/:id/menu-items/:itemId/availability': { state: 'sold_out' },
      'PATCH /v1/tax-groups/:id': { name: 'Taken over' },
      'POST /v1/tax-groups/:id/rates': { kind: 'gst', rate_bps: 1800, effective_from: '2030-01-01' },
      'PATCH /v1/kitchen/stations/:id': { name: 'Taken over' },
      'PATCH /v1/areas/:id': { name: 'Taken over' },
      'PATCH /v1/tables/:id': { label: 'X' },
      'PUT /v1/tables/:id/manual-status': { status: 'blocked' },
      'POST /v1/tables/:id/sessions': { guest_count: 1 },
      'PATCH /v1/sessions/:id': { guest_count: 1 },
      'PUT /v1/branches/:id/qr-ordering': { enabled: false },
      'POST /v1/orders/:id/reject': { reason: 'Taken over' },
      'POST /v1/orders/:id/cancel': { reason: 'Taken over' },
      'POST /v1/order-items/:id/cancel': { reason: 'Taken over', quantity: 1 },
      'POST /v1/sessions/:id/transfer': { from_table_id: null, to_table_id: crypto.randomUUID() },
      'POST /v1/sessions/:id/merge': { table_id: crypto.randomUUID(), session_id: null },
      'POST /v1/sessions/:id/release': { table_id: crypto.randomUUID() },
      'POST /v1/kitchen/tickets/:id/advance': { to: 'ready' },
      'POST /v1/kitchen/tickets/:id/serve': {},
      'POST /v1/kitchen/order-items/:id/cannot-make': { sold_out: true },
      'PUT /v1/branches/:id/kitchen': { one_tap: true },
      'PATCH /v1/printers/:id': { name: 'Taken over' },
      'POST /v1/print-agent/jobs/:id/result': { ok: true },
      'POST /v1/sessions/:id/bill-preview': {},
      'POST /v1/sessions/:id/bills': { expected_total_paise: 0 },
      'POST /v1/sessions/:id/close': { unpaid_reason: 'Taken over' },
      'POST /v1/bills/:id/void': { reason: 'Taken over' },
      'POST /v1/bills/:id/payments': { id: crypto.randomUUID(), method: 'upi', amount_paise: 100 },
      'POST /v1/bills/:id/credit-notes': {
        reason: 'Taken over',
        items: [{ bill_item_id: crypto.randomUUID(), quantity: 1 }],
      },
      'POST /v1/payments/:id/refunds': { amount_paise: 100, reason: 'Taken over' },
      'POST /v1/bills/:id/credit-preview': { items: [{ bill_item_id: crypto.randomUUID(), quantity: 1 }] },
      'POST /v1/bills/:id/share': {},
      'POST /v1/bills/:id/payment-qr': { amount_paise: 100 },
      'POST /v1/shifts/:id/movements': { amount_paise: -100, reason: 'Taken over' },
      'POST /v1/shifts/:id/close': { counted_cash_paise: 0 },
      'POST /v1/support/tickets/:id/messages': { body: 'Taken over' },
      'PUT /v1/support/tickets/:id/status': { status: 'resolved' },
    };
    // A's own print agent, for the agent's endpoints.
    const agent = (await a.enrol('Agent', 'print_agent')).client;
    // Taken from the running app, so a new endpoint is covered (or fails here) by itself.
    const targets = server.routes.filter(
      (r) => r.url.includes('/:') && r.method !== 'HEAD' && !r.access.startsWith('platform') && r.access !== 'public',
    );
    expect(targets.length).toBeGreaterThan(5);
    for (const { method, url } of targets) {
      const id = inB[url.split('/:')[0]?.replace('/v1/', '') ?? ''];
      if (!id) throw new Error(`The test needs an id of B for ${url}`);
      const path =
        url
          .replace('/v1', '')
          .replace(':id', id)
          .replace(':itemId', inB['menu/items'] ?? '')
          .replace(':name', id) +
        (url.endsWith('/changes') ? '?after=0' : '') +
        (url.startsWith('/v1/reports/') ? `?branch_id=${b.branchId}&from=2026-01-01&to=2026-01-31` : '');
      const caller = url.startsWith('/v1/print-agent/') ? agent : a.owner;
      const response = await caller.send(method, path, bodies[`${method} ${url}`]);
      expect(response.status, `${method} ${url}`).toBe(404);
    }
    expect((await ok(b.owner.get('/auth/me'))).branches[0].name).toBe('Main');
    const theirs = JSON.stringify([
      await ok(b.owner.get(`/menu?branch_id=${b.branchId}`)),
      await ok(b.owner.get(`/branches/${b.branchId}/floor`)),
    ]);
    expect(theirs).not.toContain('Taken over');
    // Nor does A's agent get B's tickets to print.
    expect((await ok(agent.get('/print-agent/jobs'))).jobs).toEqual([]);
    const job = await db.query('select status from app.print_jobs where id = $1', [inB['print-agent/jobs']]);
    expect(job.rows[0].status).toBe('queued');
    expect(theirs).toContain('Secret dish');
  });

  it('cannot mix records of B into its own menu and floor', async () => {
    const mine = (await ok(a.owner.post('/menu/categories', category('Also mine')))).id;
    const station = { branch_id: a.branchId, station_id: inB['kitchen/stations'] };
    const own = (await ok(a.owner.post('/menu/items', dish(mine, 'Own dish')))).id;
    const attempts = [
      a.owner.post('/menu/categories', category('X', { tax_group_id: inB['tax-groups'] })),
      a.owner.post('/menu/items', dish(inB['menu/categories'] ?? '', 'X')),
      a.owner.post('/menu/items', dish(mine, 'X', { tax_group_id: inB['tax-groups'] })),
      a.owner.post('/menu/items', dish(mine, 'X', { modifier_group_ids: [inB['menu/modifier-groups']] })),
      a.owner.post('/menu/items', dish(mine, 'X', { station })),
      a.owner.put(`/menu/categories/${mine}/station`, station),
      a.owner.put(`/branches/${a.branchId}/menu-items/${inB['menu/items']}/availability`, { state: 'sold_out' }),
      a.owner.put(`/branches/${b.branchId}/menu-items/${own}/availability`, { state: 'sold_out' }),
      a.owner.post('/tables', { branch_id: a.branchId, area_id: inB.areas, seats: 2, labels: ['X'] }),
      a.owner.get(`/menu?branch_id=${b.branchId}`),
      a.owner.post('/orders/approve', { order_ids: [inB.orders] }),
      a.owner.get(`/kitchen/stations?branch_id=${b.branchId}`),
      a.owner.get(`/kitchen/tickets?branch_id=${b.branchId}`),
      a.owner.get(`/printers?branch_id=${b.branchId}`),
      a.owner.post('/printers', {
        branch_id: a.branchId,
        name: 'X',
        address: '10.0.0.1',
        paper_mm: 80,
        station_id: inB['kitchen/stations'],
      }),
    ];
    const statuses = (await Promise.all(attempts)).map((r) => r.status);
    expect(statuses).toEqual(attempts.map(() => 404));
    const picture = `${b.me.restaurant.id}/abc.webp`;
    expect((await a.owner.post('/menu/items', dish(mine, 'X', { image_path: picture }))).status).toBe(400);
    // Sorting ignores ids it cannot see.
    await ok(a.owner.put('/menu/sort-order', { kind: 'dishes', ids: [own, inB['menu/items']] }));
  });

  it('cannot hire into a branch or role of B', async () => {
    const person = { display_name: 'Spy', pin: '4821' };
    const branch = await a.owner.post('/staff', { ...person, role_id: a.role('waiter'), branch_ids: [b.branchId] });
    const role = await a.owner.post('/staff', { ...person, role_id: b.role('waiter'), branch_ids: [a.branchId] });
    expect([branch.status, role.status]).toEqual([404, 404]);
  });

  it('gives its guests nothing of B', async () => {
    await ok(a.owner.put(`/branches/${a.branchId}/qr-ordering`, { enabled: true }));
    await ok(a.owner.post('/tables', { branch_id: a.branchId, area_id: null, seats: 2, labels: ['G1'] }));
    await a.enrol();
    const { codes } = await ok(a.owner.get(`/branches/${a.branchId}/qr-ordering`));
    const guest = server.phone();
    const home = await ok(guest.post(`/public/qr/${codes[0].url.split('/t/')[1]}/join`));
    expect(JSON.stringify(home)).not.toContain('Secret');
    const stolen = await guest.post('/public/orders', cart(28000, [{ variant_id: inB.variant }]));
    expect(stolen.code).toBe('ITEM_UNAVAILABLE');
    expect(JSON.stringify(stolen.body)).not.toContain('Secret');
  });

  it('sees only its own staff, devices and history', async () => {
    const menu = `/menu?branch_id=${a.branchId}`;
    const floor = `/branches/${a.branchId}/floor`;
    const inbox = `/branches/${a.branchId}/orders`;
    const qr = `/branches/${a.branchId}/qr-ordering`;
    const paths = ['/staff', '/devices', '/audit-logs', '/tax-registrations', '/tax-groups', menu, floor, inbox, qr];
    const lists = paths.map((path) => ok(a.owner.get(path)));
    const all = JSON.stringify(await Promise.all(lists));
    for (const secret of [inB.staff, inB.devices, 'Restaurant B', 'Secret']) expect(all).not.toContain(secret);
  });
});

describe('limits of each database role', () => {
  it('stops a restaurant from changing its own plan, status or history', async () => {
    const run = (statement: string) =>
      withTenant(server.deps.db, a.me.restaurant.id, (tx) => sql.raw(statement).execute(tx));
    for (const statement of [
      `update app.subscriptions set status = 'active'`,
      `update app.restaurants set status = 'active'`,
      `update app.audit_logs set action = 'x'`,
      `delete from app.audit_logs`,
    ]) {
      await expect(run(statement), statement).rejects.toThrow('permission denied');
    }
    await expect(run('select app.start_trial()')).rejects.toThrow('TRIAL_ALREADY_USED');
  });

  it('keeps Super Admin away from what restaurants do', async () => {
    for (const table of [
      'staff_members',
      'devices',
      'domain_events',
      'idempotency_keys',
      'menu_items',
      'table_sessions',
      'orders',
    ]) {
      await expect(sql`select 1 from ${sql.table(`app.${table}`)}`.execute(server.deps.platformDb)).rejects.toThrow(
        'permission denied',
      );
    }
  });

  it('does not open Super Admin to restaurant staff', async () => {
    expect((await a.owner.get('/platform/restaurants')).status).toBe(401);
    const login = await a.owner.post('/platform/login', { email: a.email, password: PASSWORD });
    expect(login.code).toBe('WRONG_LOGIN');
  });
});
