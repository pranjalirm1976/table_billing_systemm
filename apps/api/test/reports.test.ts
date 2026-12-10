// Reports, the dashboard and guests' feedback. docs/architecture/07, Phase 7: every report must
// equal a direct sum of the bills; the business day ends at 04:00, the GST period at midnight.
import type { Bill, Dashboard, KitchenBoard, Menu, Report, ReportSection } from '@pos/contracts';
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

/** A restaurant with 5% GST, a till with a cashier and a manager; Paneer ₹280, Dal ₹360, Naan ₹60. */
async function restaurant() {
  const r = await newRestaurant(server.client);
  const { tax_registrations } = await ok(r.owner.get('/tax-registrations'));
  await ok(
    r.owner.put(`/tax-registrations/${tax_registrations[0].id}`, {
      scheme: 'regular',
      gstin: '27AAPFU0939F1ZV',
      legal_name: 'Spice Garden Foods LLP',
      state_code: '27',
    }),
  );
  const food = await ok(
    r.owner.post('/tax-groups', {
      name: 'Restaurant service',
      hsn_sac: '996331',
      rate: { kind: 'gst', rate_bps: 500, effective_from: '2026-01-01' },
    }),
  );
  const mains = (await ok(r.owner.post('/menu/categories', category('Mains')))).id;
  for (const [name, rupees] of [
    ['Paneer Tikka', 280],
    ['Dal Makhani', 360],
    ['Butter Naan', 60],
  ] as const) {
    await ok(
      r.owner.post(
        '/menu/items',
        dish(mains, name, {
          tax_group_id: food.tax_group.id,
          variants: [{ name: 'Regular', price_paise: rupees * 100 }],
        }),
      ),
    );
  }
  await ok(
    r.owner.post('/tables', { branch_id: r.branchId, area_id: null, seats: 4, labels: ['1', '2', '3', '4', '5'] }),
  );
  const menu: Menu = await ok(r.owner.get(`/menu?branch_id=${r.branchId}`));
  const variant = (name: string) => menu.dishes.find((d) => d.name === name)?.variants[0]?.id as string;
  const till = (await r.enrol('Counter', 'pos')).client;
  const cashierId = await r.addWithPin('cashier', '2580');
  await ok(till.post('/device/pin-login', { staff_id: cashierId, pin: '2580' }));
  const managerId = await r.addWithPin('manager', '5937');
  const approval = { staff_id: managerId, pin: '5937' };
  const tableId = async (label: string) =>
    (await ok(r.owner.get(`/branches/${r.branchId}/floor`))).tables.find((t: { label: string }) => t.label === label)
      .id;
  const order = async (label: string, dishes: [string, number][]) =>
    ok(
      till.post('/orders', {
        client_request_id: crypto.randomUUID(),
        table_id: await tableId(label),
        session_id: null,
        guest_count: 2,
        items: dishes.map(([name, quantity]) => ({
          variant_id: variant(name),
          quantity,
          option_ids: [],
          instructions: null,
        })),
        taken_seconds_ago: 0,
        taken_by: null,
      }),
    ) as Promise<{ session_id: string }>;
  const bill = async (visit: string, body: object = {}, by: Client = till): Promise<Bill> => {
    const { total_paise } = await ok(till.post(`/sessions/${visit}/bill-preview`, body));
    return (await ok(by.post(`/sessions/${visit}/bills`, { ...body, expected_total_paise: total_paise }))).bills[0];
  };
  const pay = (b: Bill, method: string, by: Client = till) =>
    ok(
      by.post(`/bills/${b.id}/payments`, {
        id: crypto.randomUUID(),
        method,
        amount_paise: b.due_paise,
        ...(method === 'cash' ? { cash_tendered_paise: b.due_paise } : { reference: '412345678901' }),
      }),
    );
  const clock = await db.query(`select app.business_date(now(), 'Asia/Kolkata', '04:00')::text as today,
    (now() at time zone 'Asia/Kolkata')::date::text as calendar`);
  // Between midnight and 04:00 the business day is still yesterday, while GST is already today.
  const { today, calendar } = clock.rows[0] as { today: string; calendar: string };
  const report = (name: string, from = today, to = from, by: Client = r.owner): Promise<Report> =>
    ok(by.get(`/reports/${name}?branch_id=${r.branchId}&from=${from}&to=${to}`));
  return { ...r, till, approval, variant, tableId, order, bill, pay, today, calendar, report };
}

type R = Awaited<ReturnType<typeof restaurant>>;

const part = (report: Report, title: string) => report.sections.find((s) => s.title === title) as ReportSection;
const total = (s: ReportSection, key: string) => Number(s.total?.[key] ?? 0);
const sum = (s: ReportSection, key: string, keep: (row: ReportSection['rows'][number]) => boolean = () => true) =>
  s.rows.filter(keep).reduce((n, row) => n + Number(row[key] ?? 0), 0);

/**
 * One evening: cash, UPI with a manager's discount, a void, a dish given back with cash, a guest's
 * QR order with feedback, a dish the kitchen could not make after starting it, and a table that
 * left without paying.
 */
async function evening(r: R) {
  await ok(r.till.post('/shifts', { opening_float_paise: 100000 }));

  const one = await r.order('1', [
    ['Dal Makhani', 1],
    ['Butter Naan', 2],
  ]);
  const first = await r.bill(one.session_id);
  const paidFirst = (await r.pay(first, 'cash')).bill as Bill;
  const naan = paidFirst.items.find((i) => i.description === 'Butter Naan')?.id;
  await ok(
    r.till.post(`/bills/${first.id}/credit-notes`, {
      reason: 'Naan was burnt',
      items: [{ bill_item_id: naan, quantity: 1 }],
      refund_payment_id: paidFirst.payments[0]?.id,
      approval: r.approval,
    }),
  );

  const two = await r.order('2', [['Paneer Tikka', 2]]);
  const discount = { kind: 'percent', value: 1000, reason: 'Regular guest' };
  const second = await r.bill(two.session_id, { discount, approval: r.approval });
  await r.pay(second, 'upi');

  const three = await r.order('3', [['Dal Makhani', 1]]);
  const third = await r.bill(three.session_id);
  await ok(r.owner.post(`/bills/${third.id}/void`, { reason: 'Wrong table' }));

  // A guest orders by QR, the owner bills and takes UPI, and the guest rates the visit.
  await ok(r.owner.put(`/branches/${r.branchId}/qr-ordering`, { enabled: true, approval_mode: 'auto' }));
  const { codes } = await ok(r.owner.get(`/branches/${r.branchId}/qr-ordering`));
  const code = codes.find((c: { label: string }) => c.label === '4');
  const guest = server.phone();
  await ok(guest.post(`/public/qr/${code.url.split('/t/')[1]}/join`));
  expect(await guest.post('/public/feedback', { rating: 5, comment: null })).toMatchObject({
    status: 409,
    code: 'VISIT_NOT_OVER',
  });
  await ok(guest.post('/public/orders', cart(28000, [{ variant_id: r.variant('Paneer Tikka') }])));
  const visit4 = (await ok(r.owner.get(`/branches/${r.branchId}/floor`))).tables.find(
    (t: { label: string }) => t.label === '4',
  ).session.id;
  const fourth = await r.bill(visit4, {}, r.owner);
  await r.pay(fourth, 'upi', r.owner);
  await ok(guest.post('/public/feedback', { rating: 4, comment: "=cmd|' /C calc'!A0 Lovely paneer" }));
  expect(await guest.post('/public/feedback', { rating: 1, comment: null })).toMatchObject({ code: 'FEEDBACK_GIVEN' });

  // The kitchen starts the naan, then cannot make it; the table leaves without paying for the dal.
  const five = await r.order('5', [
    ['Butter Naan', 1],
    ['Dal Makhani', 1],
  ]);
  const board: KitchenBoard = await ok(r.owner.get(`/kitchen/tickets?branch_id=${r.branchId}`));
  const ticket = board.tickets.find((t) => t.table === '5' && t.items.some((i) => i.name === 'Butter Naan'));
  await ok(r.owner.post(`/kitchen/tickets/${ticket?.id}/advance`, { to: 'preparing' }));
  const naanItem = ticket?.items.find((i) => i.name === 'Butter Naan')?.id;
  await ok(r.owner.post(`/kitchen/order-items/${naanItem}/cannot-make`, { sold_out: false }));
  await ok(r.owner.post(`/sessions/${five.session_id}/close`, { unpaid_reason: 'Guests left without paying' }));
  return { first, second, third, fourth };
}

describe('reports of one evening', () => {
  it('add up to the bills, each report the same way', async () => {
    const r = await restaurant();
    const bills = await evening(r);
    const direct = (
      await db.query(
        `select count(*)::int as bills, sum(items_paise)::int as items, sum(discount_paise)::int as discount,
                sum(taxable_paise)::int as taxable, sum(tax_paise)::int as tax, sum(total_paise)::int as total
         from app.bills where branch_id = $1 and status = 'issued'`,
        [r.branchId],
      )
    ).rows[0];
    expect(direct.total).toBe(bills.first.total_paise + bills.second.total_paise + bills.fourth.total_paise);

    const sales = part(await r.report('sales'), 'By day');
    expect(sales.rows).toHaveLength(1);
    expect(sales.total).toMatchObject({
      bills: 3,
      voided: 1,
      items: direct.items,
      discount: direct.discount,
      taxable: direct.taxable,
      tax: direct.tax,
      total: direct.total,
      credited: 6300,
      net: direct.total - 6300,
    });

    const items = part(await r.report('items'), 'By dish');
    expect(total(items, 'gross')).toBe(direct.items);
    expect(total(items, 'discount')).toBe(direct.discount);
    expect(total(items, 'taxable')).toBe(direct.taxable);
    expect(items.rows.find((i) => i.dish === 'Butter Naan')).toMatchObject({ quantity: 2, cancelled: 1, credited: 1 });

    const hours = part(await r.report('hours'), 'By hour');
    expect(total(hours, 'total')).toBe(direct.total);
    expect(total(hours, 'bills')).toBe(3);

    const tables = part(await r.report('tables'), 'By table');
    expect(total(tables, 'total')).toBe(direct.total);
    expect(tables.rows.find((t) => t.table_label === '2')).toMatchObject({ bills: 1, visits: 1, guests: 2 });

    const staff = part(await r.report('staff'), 'By person');
    expect(total(staff, 'billed')).toBe(direct.total);
    expect(total(staff, 'discounts')).toBe(direct.discount);
    expect(total(staff, 'voids')).toBe(1);

    const discounts = part(await r.report('discounts'), 'Each discount');
    expect(discounts.rows).toEqual([
      expect.objectContaining({ bill: bills.second.doc_number, discount: '10.00%', amount: direct.discount }),
    ]);

    const payments = await r.report('payments');
    const methods = part(payments, 'By method');
    const paid = (
      await db.query(
        `select (select sum(amount_paise) from app.payments where branch_id = $1 and status = 'succeeded')::int as received,
                (select sum(amount_paise) from app.refunds where branch_id = $1)::int as refunded`,
        [r.branchId],
      )
    ).rows[0];
    expect(methods.total).toMatchObject({ amount: paid.received, refunded: 6300, net: paid.received - 6300 });
    expect(paid.received).toBe(direct.total); // all three bills fully paid
    expect(methods.rows.find((m) => m.method === 'Cash')).toMatchObject({
      amount: bills.first.total_paise,
      refunded: 6300,
    });
    expect(part(payments, 'Cash drawers').rows).toHaveLength(1);

    const sources = part(await r.report('sources'), 'By who ordered');
    expect(sources.rows.find((s) => s.source === 'Guests by QR')).toMatchObject({ orders: 1, value: 28000 });

    // GST: the documents make the sales, the tax by rate makes the tax less the credit notes.
    const gst = await r.report('gst', r.calendar);
    const documents = part(gst, 'Documents');
    expect(sum(documents, 'total', (d) => d.document !== 'Credit notes (subtract)')).toBe(direct.total);
    expect(documents.rows.find((d) => d.document === 'Credit notes (subtract)')).toMatchObject({
      count: 1,
      total: 6300,
    });
    const creditTax = (
      await db.query('select sum(tax_paise)::int as t from app.credit_notes where branch_id = $1', [r.branchId])
    ).rows[0].t;
    expect(total(part(gst, 'Tax by rate'), 'tax')).toBe(direct.tax - creditTax);
    expect(part(gst, 'Numbers issued').total).toMatchObject({ count: 5, voided: 1 }); // 4 bills and a credit note
    expect(part(gst, 'HSN and SAC').rows).toEqual([{ hsn: '996331', quantity: 6, taxable: direct.taxable }]);

    const leakage = await r.report('leakage');
    expect(part(leakage, 'Bills voided').rows).toEqual([
      expect.objectContaining({ bill: bills.third.doc_number, total: bills.third.total_paise, reason: 'Wrong table' }),
    ]);
    expect(part(leakage, 'Tables closed without payment').rows).toEqual([
      expect.objectContaining({ table_label: '5', unbilled: 1, reason: 'Guests left without paying' }),
    ]);
    expect(part(leakage, 'Dishes taken back after cooking started').rows).toEqual([
      expect.objectContaining({ dish: 'Butter Naan', quantity: 1, value: 6000, stage: 'Being cooked' }),
    ]);
    expect(part(leakage, 'Credit notes').rows).toEqual([
      expect.objectContaining({ bill: bills.first.doc_number, total: 6300, refunded: 6300, reason: 'Naan was burnt' }),
    ]);

    const feedback = await r.report('feedback');
    expect(part(feedback, 'Ratings').rows.find((s) => s.stars === 4)).toMatchObject({ guests: 1 });
    expect(part(feedback, 'Ratings').note).toBe('Average 4.0 of 5.');
    expect(part(feedback, 'What guests wrote').rows[0]).toMatchObject({ table_label: '4', rating: 4 });

    // The dashboard tells the same story for today.
    const dash: Dashboard = await ok(r.owner.get(`/dashboard?branch_id=${r.branchId}`));
    expect(dash.today).toMatchObject({ total_paise: direct.total, bills: 3, qr_orders: 1 });
    expect(dash.today.paid_paise).toBe(paid.received - 6300);
    expect(dash.leaking).toMatchObject({
      voids: 1,
      voids_paise: bills.third.total_paise,
      discounts_paise: direct.discount,
      cancelled_after_start: 1,
      cancelled_after_start_paise: 6000,
      unpaid_closes: 1,
      credit_notes_paise: 6300,
    });
    // Three of each; the dal is worth more. A voided bill's dishes were still ordered and cooked.
    expect(dash.selling.slice(0, 2)).toEqual([
      { name: 'Dal Makhani', quantity: 3, paise: 108000 },
      { name: 'Paneer Tikka', quantity: 3, paise: 84000 },
    ]);
    expect(dash.days).toHaveLength(30);
    expect(dash.open_tables).toBe(1); // voiding table 3's bill reopened it for more food
  });

  it('gives a spreadsheet in rupees that a comment cannot take over', async () => {
    const r = await restaurant();
    await evening(r);
    const csv = await r.owner.get(`/reports/feedback?branch_id=${r.branchId}&from=${r.today}&to=${r.today}&format=csv`);
    expect(csv.status).toBe(200);
    const text = String(csv.body);
    expect(text.startsWith('﻿"Guest feedback, ')).toBe(true);
    expect(text).toContain(`,'=cmd|' /C calc'!A0 Lovely paneer`);
    expect(text).not.toContain(',=cmd');
    const sales = String(
      (await r.owner.get(`/reports/sales?branch_id=${r.branchId}&from=${r.today}&to=${r.today}&format=csv`)).body,
    );
    expect(sales).toContain('Billed (Rs)');
    expect(sales).toMatch(/\r\nTotal,3,1,/);
  });

  it('shows a branch only to those who work there, and only with the right', async () => {
    const r = await restaurant();
    const other = await restaurant();
    const theirs = await other.owner.get(`/reports/sales?branch_id=${r.branchId}&from=${r.today}&to=${r.today}`);
    expect(theirs.status).toBe(404);
    expect((await other.owner.get(`/dashboard?branch_id=${r.branchId}`)).status).toBe(404);
    // A cashier runs the till but does not read reports.
    expect((await r.till.get(`/reports/sales?branch_id=${r.branchId}&from=${r.today}&to=${r.today}`)).status).toBe(403);
    const long = await r.owner.get(`/reports/sales?branch_id=${r.branchId}&from=2025-01-01&to=2026-12-31`);
    expect(long.status).toBe(400);
  });
});

describe('the edges of a day', () => {
  /** Moves an issued bill to another moment, as if it had been issued then. */
  async function issuedAt(id: string, at: string, businessDate: string) {
    const client = await db.connect();
    try {
      await client.query('begin');
      await client.query('set local session_replication_role = replica'); // issued bills are locked
      await client.query('update app.bills set issued_at = $2, business_date = $3 where id = $1', [
        id,
        at,
        businessDate,
      ]);
      await client.query('commit');
    } finally {
      client.release();
    }
  }

  it('counts a bill after midnight in the business day, and in the next month for GST', async () => {
    const r = await restaurant();
    const late = await r.bill((await r.order('1', [['Dal Makhani', 1]])).session_id);
    const later = await r.bill((await r.order('2', [['Paneer Tikka', 1]])).session_id);
    // 31 March, the last day of the financial year: 23:30, and 01:30 the next night.
    await issuedAt(late.id, '2026-03-31T23:30:00+05:30', '2026-03-31');
    await issuedAt(later.id, '2026-04-01T01:30:00+05:30', '2026-03-31');

    const sales = part(await r.report('sales', '2026-03-31'), 'By day');
    expect(sales.total).toMatchObject({ bills: 2, total: late.total_paise + later.total_paise });
    expect(part(await r.report('sales', '2026-04-01'), 'By day').total).toMatchObject({ bills: 0 });

    const march = part(await r.report('gst', '2026-03-31'), 'Documents');
    const april = part(await r.report('gst', '2026-04-01'), 'Documents');
    expect(march.rows).toEqual([expect.objectContaining({ count: 1, total: late.total_paise })]);
    expect(april.rows).toEqual([expect.objectContaining({ count: 1, total: later.total_paise })]);

    // The night's hours come in the order of the night.
    const hours = part(await r.report('hours', '2026-03-31'), 'By hour');
    expect(hours.rows.map((h) => h.hours)).toEqual(['23:00–00:00', '01:00–02:00']);
  });

  it('keeps a summary of a closed day that equals its report, however often it is built', async () => {
    const r = await restaurant();
    const { day, next } = (
      await db.query(`select ($1::date - 2)::text as day, ($1::date - 1)::text as next`, [r.today])
    ).rows[0];
    const a = await r.bill((await r.order('1', [['Dal Makhani', 1]])).session_id);
    await r.pay(a, 'upi');
    const b = await r.bill((await r.order('2', [['Paneer Tikka', 2]])).session_id);
    await issuedAt(a.id, `${day}T23:30:00+05:30`, day);
    await issuedAt(b.id, `${next}T01:30:00+05:30`, day);

    await db.query('select app.build_day($1, $2)', [r.branchId, day]);
    await db.query('select app.build_day($1, $2)', [r.branchId, day]);
    await db.query('select app.build_day($1, $2)', [r.branchId, r.today]); // not over: nothing
    const rows = (await db.query('select * from app.daily_branch_summary where branch_id = $1', [r.branchId])).rows;
    expect(rows).toHaveLength(1);
    const sales = part(await r.report('sales', day), 'By day');
    expect(rows[0]).toMatchObject({
      business_date: day,
      bills_count: 2,
      total_paise: String(sales.total?.total),
      tax_paise: String(sales.total?.tax),
      by_hour: { '23': a.total_paise, '1': b.total_paise },
    });

    // The dashboard reads that day from the summary, and the other days from the bills.
    const live: Dashboard = await ok(r.owner.get(`/dashboard?branch_id=${r.branchId}`));
    expect(live.days.find((d) => d.date === day)).toEqual({ date: day, total_paise: sales.total?.total, bills: 2 });
    await db.query('update app.daily_branch_summary set total_paise = 1 where branch_id = $1', [r.branchId]);
    const dash: Dashboard = await ok(r.owner.get(`/dashboard?branch_id=${r.branchId}`));
    expect(dash.days.find((d) => d.date === day)?.total_paise).toBe(1);
  });
});
