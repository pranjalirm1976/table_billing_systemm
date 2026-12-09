// Bills, payments and cash shifts. docs/architecture/04 §4.3, §4.7, §4.9; 05 §5.6; 07, Phase 6.
import type { Bill, BillPreview, Menu, SessionBills } from '@pos/contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FakeGateway } from '../src/modules/billing/index.ts';
import { checkGatewayPayments } from '../src/modules/billing/index.ts';
import { type Client, category, dish, newRestaurant, ok, ownerSql, startApp } from './helpers.ts';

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

type Scheme = 'regular' | 'composition' | 'unregistered';

/**
 * A restaurant with 5% GST on food, a till with a cashier (5% discount limit), a manager
 * who can approve up to 20%, and a menu: Paneer Tikka ₹280, Dal Makhani ₹360, Naan ₹60.
 */
async function restaurant({ scheme = 'regular' as Scheme, inclusive = false } = {}) {
  const r = await newRestaurant(server.client);
  const { tax_registrations } = await ok(r.owner.get('/tax-registrations'));
  await ok(
    r.owner.put(`/tax-registrations/${tax_registrations[0].id}`, {
      scheme,
      gstin: scheme === 'unregistered' ? null : '27AAPFU0939F1ZV',
      legal_name: 'Spice Garden Foods LLP',
      state_code: '27',
    }),
  );
  if (inclusive)
    await db.query('update app.restaurants set prices_include_tax = true where id = $1', [r.me.restaurant.id]);
  const food = await ok(
    r.owner.post('/tax-groups', {
      name: 'Restaurant service',
      hsn_sac: '996331',
      rate: { kind: 'gst', rate_bps: 500, effective_from: '2026-01-01' },
    }),
  );
  const mains = (await ok(r.owner.post('/menu/categories', category('Mains')))).id;
  const add = (name: string, rupees: number) =>
    ok(
      r.owner.post(
        '/menu/items',
        dish(mains, name, {
          tax_group_id: food.tax_group.id,
          variants: [{ name: 'Regular', price_paise: rupees * 100 }],
        }),
      ),
    );
  await add('Paneer Tikka', 280);
  await add('Dal Makhani', 360);
  await add('Butter Naan', 60);
  await ok(r.owner.post('/tables', { branch_id: r.branchId, area_id: null, seats: 4, labels: ['1', '2', '3'] }));
  const menu: Menu = await ok(r.owner.get(`/menu?branch_id=${r.branchId}`));
  const variant = (name: string) => menu.dishes.find((d) => d.name === name)?.variants[0]?.id as string;

  const till = (await r.enrol('Counter', 'pos')).client;
  const cashierId = await r.addWithPin('cashier', '2580');
  await ok(till.post('/device/pin-login', { staff_id: cashierId, pin: '2580' }));
  const managerId = await r.addWithPin('manager', '5937');
  const floor = async () => ok(r.owner.get(`/branches/${r.branchId}/floor`));
  const tableId = async (label: string) => (await floor()).tables.find((t: { label: string }) => t.label === label).id;
  const order = async (label: string, dishes: [string, number][], by: Client = till) =>
    ok(
      by.post('/orders', {
        client_request_id: crypto.randomUUID(),
        table_id: await tableId(label),
        session_id: null,
        guest_count: null,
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
  const preview = (visit: string, body: object = {}): Promise<BillPreview> =>
    ok(till.post(`/sessions/${visit}/bill-preview`, body));
  /** Issues what the preview shows, as the cashier would. */
  const bill = async (visit: string, body: object = {}, by: Client = till) => {
    const { total_paise } = await preview(visit, body);
    return by.post(`/sessions/${visit}/bills`, { ...body, expected_total_paise: total_paise });
  };
  const bills = (visit: string): Promise<SessionBills> => ok(till.get(`/sessions/${visit}/bills`));
  const pay = (billId: string, body: object, by: Client = till) =>
    by.post(`/bills/${billId}/payments`, { id: crypto.randomUUID(), ...body });
  const approval = { staff_id: managerId, pin: '5937' };
  return { ...r, till, cashierId, managerId, approval, order, preview, bill, bills, pay, floor, variant };
}

describe('issuing a bill', () => {
  it('works out the example from the design: ₹920, 10% off with a manager, 5% GST, ₹869', async () => {
    const r = await restaurant();
    const { session_id } = await r.order('1', [
      ['Paneer Tikka', 2],
      ['Dal Makhani', 1],
    ]);
    const discount = { kind: 'percent', value: 1000, reason: 'Regular guest' };
    const [shown] = (await r.preview(session_id, { discount })).bills;
    expect(shown).toMatchObject({
      doc_type: 'tax_invoice',
      items_paise: 92000,
      discount_paise: 9200,
      taxable_paise: 82800,
      tax_paise: 4140,
      round_off_paise: -40,
      total_paise: 86900,
    });

    // 10% is above the cashier's 5%: a manager's PIN, given in the same request.
    const refused = await r.bill(session_id, { discount });
    expect(refused).toMatchObject({ status: 403, code: 'APPROVAL_REQUIRED' });
    const wrongPin = await r.bill(session_id, { discount, approval: { ...r.approval, pin: '0000' } });
    expect(wrongPin.status).toBe(403);
    const { bills } = await ok(r.bill(session_id, { discount, approval: r.approval }));
    const issued: Bill = bills[0];
    expect(issued).toMatchObject({
      status: 'issued',
      doc_number: 'A1/2627/000001',
      table: '1',
      total_paise: 86900,
      due_paise: 86900,
      discount_reason: 'Regular guest',
    });
    expect(issued.taxes).toEqual([
      { component: 'cgst', rate_bps: 250, taxable_paise: 82800, amount_paise: 2070 },
      { component: 'sgst', rate_bps: 250, taxable_paise: 82800, amount_paise: 2070 },
    ]);
    expect(issued.items.map((i) => [i.description, i.quantity, i.gross_paise])).toEqual([
      ['Paneer Tikka', 2, 56000],
      ['Dal Makhani', 1, 36000],
    ]);
    const { rows } = await db.query(
      `select action, after from app.audit_logs where entity_id = $1 and action = 'bill.issued'`,
      [issued.id],
    );
    expect(rows[0].after).toMatchObject({ number: 'A1/2627/000001', approved_by: r.managerId });

    // The table is paying: guests and waiters cannot add to it until the bill is voided.
    const table = (await r.floor()).tables.find((t: { label: string }) => t.label === '1');
    expect(table.status).toBe('billing');
    await expect(r.order('1', [['Butter Naan', 1]])).rejects.toThrow('BILL_IN_PROGRESS');
  });

  it('refuses when the table changed after the cashier looked', async () => {
    const r = await restaurant();
    const { session_id } = await r.order('1', [['Dal Makhani', 1]]);
    const { total_paise } = await r.preview(session_id);
    await r.order('1', [['Butter Naan', 1]]);
    const late = await r.till.post(`/sessions/${session_id}/bills`, { expected_total_paise: total_paise });
    expect(late).toMatchObject({ status: 409, code: 'TOTAL_CHANGED' });
    expect(late.body.error.details.total_paise).toBe(44100);
  });

  it('numbers bills without gaps, also when two tills bill the same table at once', async () => {
    const r = await restaurant();
    const other = (await r.enrol('Bar till', 'pos')).client;
    await ok(other.post('/device/pin-login', { staff_id: r.cashierId, pin: '2580' }));
    const { session_id } = await r.order('1', [['Dal Makhani', 1]]);
    const { total_paise } = await r.preview(session_id);
    const body = { expected_total_paise: total_paise };
    const answers = await Promise.all([
      r.till.post(`/sessions/${session_id}/bills`, body),
      other.post(`/sessions/${session_id}/bills`, body),
    ]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect((await r.bills(session_id)).bills).toHaveLength(1);

    const second = await r.order('2', [['Paneer Tikka', 1]]);
    await ok(r.bill(second.session_id));
    const third = await r.order('3', [['Butter Naan', 1]]);
    await ok(r.bill(third.session_id, {}, other));
    const { rows } = await db.query(
      `select doc_number from app.bills b join app.branches br on br.id = b.branch_id
       where br.restaurant_id = $1 order by doc_number`,
      [r.me.restaurant.id],
    );
    // Each till has its own series; within a series the numbers follow each other.
    expect(rows.map((x) => x.doc_number)).toEqual(['A1/2627/000001', 'A1/2627/000002', 'A2/2627/000001']);
  });

  it('splits by dish into separate invoices, and refuses a dish twice', async () => {
    const r = await restaurant();
    const { session_id } = await r.order('1', [
      ['Butter Naan', 2],
      ['Paneer Tikka', 1],
    ]);
    const lines = (await r.preview(session_id)).bills[0]?.items ?? [];
    const naan = lines.find((l) => l.description === 'Butter Naan')?.order_item_id;
    const paneer = lines.find((l) => l.description === 'Paneer Tikka')?.order_item_id;
    const parts = [
      {
        items: [
          { order_item_id: naan, quantity: 1 },
          { order_item_id: paneer, quantity: 1 },
        ],
      },
      { items: [{ order_item_id: naan, quantity: 1 }] },
    ];
    const twice = await r.till.post(`/sessions/${session_id}/bills`, {
      mode: 'by_item',
      parts: [...parts, { items: [{ order_item_id: naan, quantity: 1 }] }],
      expected_total_paise: 0,
    });
    expect(twice.code).toBe('ITEM_ALREADY_BILLED');
    const fixed = await r.till.post(`/sessions/${session_id}/bill-preview`, {
      mode: 'by_item',
      parts,
      discount: { kind: 'fixed', value: 1000, reason: 'Birthday' },
    });
    expect(fixed.status).toBe(400);
    const { bills } = await ok(r.bill(session_id, { mode: 'by_item', parts }));
    expect(bills.map((b: Bill) => b.total_paise)).toEqual([35700, 6300]);
    expect(bills.map((b: Bill) => b.doc_number)).toEqual(['A1/2627/000001', 'A1/2627/000002']);
    expect((await r.bills(session_id)).unbilled_items).toBe(0);
  });

  it('makes a bill of supply under composition, and a receipt when not registered', async () => {
    for (const [scheme, docType] of [
      ['composition', 'bill_of_supply'],
      ['unregistered', 'receipt'],
    ] as const) {
      const r = await restaurant({ scheme });
      await ok(
        r.owner.post('/printers', {
          branch_id: r.branchId,
          name: 'Counter',
          address: '10.0.0.9',
          paper_mm: 80,
          station_id: null,
        }),
      );
      const { session_id } = await r.order('1', [['Paneer Tikka', 1]]);
      const { bills } = await ok(r.bill(session_id));
      expect(bills[0]).toMatchObject({ doc_type: docType, tax_paise: 0, taxes: [], total_paise: 28000 });
      const { rows } = await db.query(`select payload from app.print_jobs where entity_id = $1 and kind = 'bill'`, [
        bills[0].id,
      ]);
      const text = rows[0].payload.lines.map((l: { text?: string }) => l.text ?? '').join('\n');
      expect(text).toContain(docType === 'bill_of_supply' ? 'BILL OF SUPPLY' : 'RECEIPT');
      if (docType === 'bill_of_supply') expect(text).toContain('not eligible to collect tax');
      expect(text).not.toContain('CGST');
    }
  });

  it('charges the menu price when prices include tax', async () => {
    const r = await restaurant({ inclusive: true });
    const { session_id } = await r.order('1', [['Paneer Tikka', 1]]);
    const { bills } = await ok(r.bill(session_id));
    expect(bills[0]).toMatchObject({ taxable_paise: 26666, tax_paise: 1334, total_paise: 28000, round_off_paise: 0 });
  });
});

describe('paying', () => {
  it('takes part cash, part UPI, gives change, and frees the table when paid', async () => {
    const r = await restaurant();
    const { session_id } = await r.order('1', [
      ['Paneer Tikka', 2],
      ['Dal Makhani', 1],
    ]);
    const { bills } = await ok(r.bill(session_id));
    const id = bills[0].id;
    expect(bills[0].total_paise).toBe(96600);

    const noDrawer = await r.pay(id, { method: 'cash', amount_paise: 50000, cash_tendered_paise: 50000 });
    expect(noDrawer.code).toBe('NO_SHIFT');
    const { shift } = await ok(r.till.post('/shifts', { opening_float_paise: 200000 }));

    const cash = await ok(r.pay(id, { method: 'cash', amount_paise: 50000, cash_tendered_paise: 60000 }));
    expect(cash).toMatchObject({ change_paise: 10000, closed: false, bill: { paid_paise: 50000, due_paise: 46600 } });
    const tooMuch = await r.pay(id, { method: 'upi', amount_paise: 50000 });
    expect(tooMuch).toMatchObject({ status: 409, code: 'BILL_OVERPAID' });
    const upi = await ok(r.pay(id, { method: 'upi', amount_paise: 46600, reference: '412345678901' }));
    expect(upi).toMatchObject({ closed: true, bill: { due_paise: 0 } });
    expect(upi.bill.payments.map((p: { verification: string }) => p.verification)).toEqual(['staff', 'staff']);
    const table = (await r.floor()).tables.find((t: { label: string }) => t.label === '1');
    expect(table.session).toBeNull();

    // The drawer: float, plus cash kept (the change went back), plus the petty cash taken out.
    await ok(r.till.post(`/shifts/${shift.id}/movements`, { amount_paise: -5000, reason: 'Milk' }));
    const closed = await ok(r.till.post(`/shifts/${shift.id}/close`, { counted_cash_paise: 244000 }));
    expect(closed.shift).toMatchObject({ expected_cash_paise: 245000, counted_cash_paise: 244000 });
    const { rows } = await db.query(
      `select after from app.audit_logs where entity_id = $1 and action = 'shift.closed'`,
      [shift.id],
    );
    expect(rows[0].after.difference_paise).toBe(-1000);
  });

  it('takes the money once when two tills are paid for the same bill at once', async () => {
    const r = await restaurant();
    const other = (await r.enrol('Bar till', 'pos')).client;
    await ok(other.post('/device/pin-login', { staff_id: r.cashierId, pin: '2580' }));
    const { session_id } = await r.order('1', [['Dal Makhani', 1]]);
    const bill: Bill = (await ok(r.bill(session_id))).bills[0];
    const body = { method: 'upi', amount_paise: bill.due_paise, reference: '412345678901' };
    const answers = await Promise.all([r.pay(bill.id, body), r.pay(bill.id, body, other)]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(answers.find((a) => a.status === 409)).toMatchObject({ code: 'BILL_OVERPAID' });
    const after: Bill = (await ok(r.till.get(`/bills/${bill.id}`))).bill;
    expect(after).toMatchObject({ paid_paise: bill.total_paise, due_paise: 0 });
    expect(after.payments).toHaveLength(1);
  });

  it('cannot void a paid bill, and a void reopens the table for more food', async () => {
    const r = await restaurant();
    await ok(r.till.post('/shifts', { opening_float_paise: 0 }));
    const { session_id } = await r.order('1', [['Dal Makhani', 1]]);
    const first: Bill = (await ok(r.bill(session_id))).bills[0];

    // The guest wants a naan after all: void, order, bill again with a new number.
    const waiterVoid = await r.till.post(`/bills/${first.id}/void`, { reason: 'Wants more' });
    expect(waiterVoid.status).toBe(403); // cashiers cannot void
    await ok(r.owner.post(`/bills/${first.id}/void`, { reason: 'Guest ordered more' }));
    await r.order('1', [['Butter Naan', 1]]);
    const second: Bill = (await ok(r.bill(session_id))).bills[0];
    expect(second).toMatchObject({ doc_number: 'A1/2627/000002', total_paise: 44100 });
    await ok(r.pay(second.id, { method: 'cash', amount_paise: 20000, cash_tendered_paise: 20000 }));
    const paidVoid = await r.owner.post(`/bills/${second.id}/void`, { reason: 'Try' });
    expect(paidVoid.code).toBe('PAID_BILL_NEEDS_CREDIT_NOTE');
    const history = await r.bills(session_id);
    expect(history.bills.map((b) => [b.doc_number, b.status])).toEqual([
      ['A1/2627/000001', 'void'],
      ['A1/2627/000002', 'issued'],
    ]);
  });

  it('re-issues a voided bill at once, with a new number and the same dishes', async () => {
    const r = await restaurant();
    const { session_id } = await r.order('1', [['Paneer Tikka', 1]]);
    const first: Bill = (await ok(r.bill(session_id))).bills[0];
    const { reissued } = await ok(r.owner.post(`/bills/${first.id}/void`, { reason: 'Wrong name', reissue: true }));
    // The owner voided from a laptop: the new bill takes that device's own series.
    expect(reissued.doc_number).not.toBe(first.doc_number);
    expect(reissued).toMatchObject({
      total_paise: first.total_paise,
      replaces_bill_id: first.id,
    });
  });

  it('does not close an unpaid table without a manager and a reason', async () => {
    const r = await restaurant();
    const { session_id } = await r.order('1', [['Paneer Tikka', 1]]);
    expect((await r.till.post(`/sessions/${session_id}/close`)).code).toBe('NOT_PAID');
    expect((await r.till.post(`/sessions/${session_id}/close`, { unpaid_reason: 'Left' })).status).toBe(403);
    await ok(r.owner.post(`/sessions/${session_id}/close`, { unpaid_reason: 'Guests left without paying' }));
    const { rows } = await db.query(
      `select after from app.audit_logs where entity_id = $1 and action = 'session.closed_unpaid'`,
      [session_id],
    );
    expect(rows[0].after).toMatchObject({ unbilled_items: 1, reason: 'Guests left without paying' });
  });
});

describe('giving money back', () => {
  /** The design's ₹869 bill, paid in cash at an open drawer. */
  async function paid869() {
    const r = await restaurant();
    const { shift } = await ok(r.till.post('/shifts', { opening_float_paise: 100000 }));
    const { session_id } = await r.order('1', [
      ['Paneer Tikka', 2],
      ['Dal Makhani', 1],
    ]);
    const discount = { kind: 'percent', value: 1000, reason: 'Regular guest' };
    const { bills } = await ok(r.bill(session_id, { discount, approval: r.approval }));
    const bill: Bill = bills[0];
    const { bill: after } = await ok(
      r.pay(bill.id, { method: 'cash', amount_paise: 86900, cash_tendered_paise: 86900 }),
    );
    const item = (name: string) => after.items.find((i: { description: string }) => i.description === name).id;
    return { r, shift, bill: after as Bill, paneer: item('Paneer Tikka'), dal: item('Dal Makhani') };
  }

  it('gives back one dish with its tax under its own number, with a manager, from the drawer', async () => {
    const { r, shift, bill, paneer } = await paid869();
    const body = {
      reason: 'Paneer was cold',
      items: [{ bill_item_id: paneer, quantity: 1 }],
      refund_payment_id: bill.payments[0]?.id,
    };
    const alone = await r.till.post(`/bills/${bill.id}/credit-notes`, body);
    expect(alone).toMatchObject({ status: 403, code: 'APPROVAL_REQUIRED' });
    const { credit_note, bill: after } = await ok(
      r.till.post(`/bills/${bill.id}/credit-notes`, { ...body, approval: r.approval }),
    );
    // 252.00 taxable, CGST and SGST 6.30 each: 264.60.
    expect(credit_note).toMatchObject({
      doc_number: 'C1/2627/000001',
      reason: 'Paneer was cold',
      taxable_paise: 25200,
      tax_paise: 1260,
      round_off_paise: 0,
      total_paise: 26460,
      items: [{ description: 'Paneer Tikka', quantity: 1, taxable_paise: 25200 }],
    });
    expect(after).toMatchObject({
      total_paise: 86900,
      credited_paise: 26460,
      refunded_paise: 26460,
      paid_paise: 60440,
      due_paise: 0,
      refund_due_paise: 0,
    });
    expect(after.items.find((i: { id: string }) => i.id === paneer).credited_quantity).toBe(1);
    expect(after.payments[0]).toMatchObject({ refundable_paise: 60440 });
    const { rows } = await db.query(
      `select after from app.audit_logs where entity_id = $1 and action = 'credit_note.issued'`,
      [bill.id],
    );
    expect(rows[0].after).toMatchObject({
      number: 'C1/2627/000001',
      against: bill.doc_number,
      approved_by: r.managerId,
    });

    // The cash went out of the drawer: 1000 + 869 - 264.60.
    const closed = await ok(r.till.post(`/shifts/${shift.id}/close`, { counted_cash_paise: 160440 }));
    expect(closed.shift).toMatchObject({ expected_cash_paise: 160440 });
  });

  it('the last note takes the round-off, the notes make the bill, and an owed refund is settled', async () => {
    const { r, bill, paneer, dal } = await paid869();
    const credit = (items: object[], refund = true) =>
      r.till.post(`/bills/${bill.id}/credit-notes`, {
        reason: 'Wrong table',
        items,
        refund_payment_id: refund ? bill.payments[0]?.id : null,
        approval: r.approval,
      });
    await ok(credit([{ bill_item_id: paneer, quantity: 1 }]));
    const { bill: after, credit_note } = await ok(
      credit(
        [
          { bill_item_id: paneer, quantity: 1 },
          { bill_item_id: dal, quantity: 1 },
        ],
        false,
      ),
    );
    expect(credit_note).toMatchObject({ doc_number: 'C1/2627/000002', round_off_paise: -40, total_paise: 60440 });
    expect(after).toMatchObject({
      credited_paise: 86900,
      refunded_paise: 26460,
      due_paise: 0,
      refund_due_paise: 60440,
    });
    expect(await credit([{ bill_item_id: dal, quantity: 1 }])).toMatchObject({ code: 'CREDIT_TOO_MANY' });

    const payment = bill.payments[0]?.id;
    const refund = (amount_paise: number) =>
      r.till.post(`/payments/${payment}/refunds`, { amount_paise, reason: 'Wrong table', approval: r.approval });
    expect(await refund(60441)).toMatchObject({ code: 'REFUND_EXCEEDS_OWED' });
    const settled = await ok(refund(60440));
    expect(settled.bill).toMatchObject({ refunded_paise: 86900, paid_paise: 0, refund_due_paise: 0 });
    expect(await refund(100)).toMatchObject({ code: 'NEEDS_CREDIT_NOTE' });
  });

  it('lets only one of two full refunds at once through', async () => {
    const { r, bill, paneer, dal } = await paid869();
    const other = (await r.enrol('Bar till', 'pos')).client;
    await ok(other.post('/device/pin-login', { staff_id: r.cashierId, pin: '2580' }));
    const body = {
      reason: 'Guest left unhappy',
      items: [
        { bill_item_id: paneer, quantity: 2 },
        { bill_item_id: dal, quantity: 1 },
      ],
      approval: r.approval,
    };
    const answers = await Promise.all([
      r.till.post(`/bills/${bill.id}/credit-notes`, body),
      other.post(`/bills/${bill.id}/credit-notes`, body),
    ]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    const { rows } = await db.query(
      'select sum(total_paise)::int as credited from app.credit_notes where bill_id = $1',
      [bill.id],
    );
    expect(rows[0].credited).toBe(86900);
  });

  it('voids an unpaid bill instead, and takes no more than a credited bill still asks', async () => {
    const r = await restaurant();
    const { session_id } = await r.order('1', [
      ['Paneer Tikka', 1],
      ['Dal Makhani', 1],
    ]);
    const { bills } = await ok(r.bill(session_id));
    const bill: Bill = bills[0];
    const dal = bill.items.find((i) => i.description === 'Dal Makhani')?.id;
    const credit = () =>
      r.till.post(`/bills/${bill.id}/credit-notes`, {
        reason: 'No dal',
        items: [{ bill_item_id: dal, quantity: 1 }],
        approval: r.approval,
      });
    expect(await credit()).toMatchObject({ code: 'USE_VOID' });
    // 280 + 360 + 5%: 672. Half paid by UPI, then the dal (378) given back without a refund.
    await ok(r.pay(bill.id, { method: 'upi', amount_paise: 20000 }));
    const { bill: after } = await ok(credit());
    expect(after).toMatchObject({ total_paise: 67200, credited_paise: 37800, paid_paise: 20000, due_paise: 9400 });
    // The database agrees: the bill asks for 94.00 more, not 472.00.
    expect(await r.pay(bill.id, { method: 'upi', amount_paise: 9401 })).toMatchObject({ code: 'BILL_OVERPAID' });
    await expect(
      db.query(
        `insert into app.payments (id, restaurant_id, branch_id, bill_id, method, status, verification, amount_paise,
           recorded_by_staff_id, idempotency_key, business_date, succeeded_at)
         select gen_random_uuid(), restaurant_id, branch_id, id, 'upi', 'succeeded', 'staff', 9401,
           issued_by_staff_id, gen_random_uuid(), business_date, now() from app.bills where id = $1`,
        [bill.id],
      ),
    ).rejects.toThrow('BILL_OVERPAID');
    const last = await ok(r.pay(bill.id, { method: 'upi', amount_paise: 9400 }));
    expect(last).toMatchObject({ closed: true, bill: { due_paise: 0 } });
  });
});

describe('the guest’s copy', () => {
  it('shares a link that shows the printed bill and its credit notes, as a page and a PDF', async () => {
    const r = await restaurant();
    await ok(r.till.post('/shifts', { opening_float_paise: 0 }));
    const { session_id } = await r.order('1', [
      ['Paneer Tikka', 1],
      ['Butter Naan', 2],
    ]);
    const bill: Bill = (await ok(r.bill(session_id))).bills[0];
    const share = await ok(r.till.post(`/bills/${bill.id}/share`, { phone: '+91 98765-43210' }));
    const token = share.url.split('/r/')[1];
    expect(share.url).toMatch(/\/r\/[\w-]{43}$/);
    expect(share.whatsapp_text).toContain(`Bill ${bill.doc_number}, ₹420`);
    expect(share.whatsapp_url).toMatch(/^https:\/\/wa\.me\/919876543210\?text=/);
    expect(await r.till.post(`/bills/${bill.id}/share`, { phone: '12345' })).toMatchObject({ status: 400 });

    // Anyone with the link, signed in or not, sees this bill and nothing else.
    const guest = server.client();
    const receipt = await ok(guest.get(`/public/receipts/${token}`));
    expect(receipt).toMatchObject({ doc_number: bill.doc_number, total_paise: 42000 });
    const text = receipt.lines.map((l: { text?: string; right?: string }) => `${l.text ?? ''} ${l.right ?? ''}`);
    expect(text).toEqual(expect.arrayContaining(['TAX INVOICE ', '2 x Butter Naan 120.00', 'TOTAL Rs 420.00']));

    // A naan comes back: the receipt shows the credit note under the bill.
    const pay = await ok(r.pay(bill.id, { method: 'cash', amount_paise: 42000, cash_tendered_paise: 42000 }));
    const naan = pay.bill.items.find((i: { description: string }) => i.description === 'Butter Naan').id;
    await ok(
      r.till.post(`/bills/${bill.id}/credit-notes`, {
        reason: 'Burnt',
        items: [{ bill_item_id: naan, quantity: 1 }],
        refund_payment_id: pay.bill.payments[0].id,
        approval: r.approval,
      }),
    );
    const after = await ok(guest.get(`/public/receipts/${token}`));
    const lines = after.lines.map((l: { text?: string; right?: string }) => `${l.text ?? ''} ${l.right ?? ''}`);
    expect(lines).toEqual(expect.arrayContaining(['CREDIT NOTE ', 'CREDIT Rs 63.00', 'Refunded by CASH 63.00']));

    const pdf = await server.app.inject({ method: 'GET', url: `/v1/public/receipts/${token}/pdf` });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.rawPayload.subarray(0, 8).toString()).toBe('%PDF-1.4');
    expect(pdf.rawPayload.toString('latin1')).toContain('(TOTAL');
    expect(pdf.rawPayload.toString('latin1')).toContain('CREDIT NOTE');

    // A wrong or a voided bill's link shows nothing.
    expect(await guest.get(`/public/receipts/${'x'.repeat(43)}`)).toMatchObject({ status: 404 });
    const second = await r.order('2', [['Dal Makhani', 1]]);
    const other: Bill = (await ok(r.bill(second.session_id))).bills[0];
    const link = (await ok(r.till.post(`/bills/${other.id}/share`, {}))).url.split('/r/')[1];
    await ok(r.owner.post(`/bills/${other.id}/void`, { reason: 'Wrong table' }));
    expect(await guest.get(`/public/receipts/${link}`)).toMatchObject({ status: 404, code: 'RECEIPT_NOT_FOUND' });
  });
});

describe('UPI through a payment gateway', () => {
  /** The restaurant connects the test gateway; table 1 has a ₹504 bill. */
  async function withGateway() {
    const r = await restaurant();
    const fake = server.deps.gateways.fake as FakeGateway;
    const connected = await ok(
      r.owner.post('/payment-accounts', {
        provider: 'fake',
        key_id: 'key_test_1',
        key_secret: 'secret-of-the-key',
        webhook_secret: 'secret-of-the-webhook',
      }),
    );
    const { session_id } = await r.order('1', [
      ['Dal Makhani', 1],
      ['Butter Naan', 2],
    ]);
    const bill: Bill = (await ok(r.bill(session_id))).bills[0];
    const qr = async (amount_paise = bill.due_paise) => {
      const shown = await ok(r.till.post(`/bills/${bill.id}/payment-qr`, { amount_paise }));
      const row = await db.query('select provider_order_id from app.payments where id = $1', [shown.payment_id]);
      return { ...shown, qr: row.rows[0].provider_order_id as string };
    };
    const deliver = (hook: { body: Buffer; headers: Record<string, string>; path: string }) =>
      server.app.inject({ method: 'POST', url: hook.path, headers: hook.headers, payload: hook.body });
    const now = async () => (await ok(r.till.get(`/bills/${bill.id}`))).bill as Bill;
    return { r, fake, bill, qr, deliver, now, account: connected.account };
  }

  it('records the money when the signed webhook comes, once, and frees the table', async () => {
    const { r, fake, qr, deliver, now, account } = await withGateway();
    expect(await ok(r.till.get('/payment-gateway'))).toEqual({ provider: 'fake' });
    expect(account.webhook_url).toMatch(/\/v1\/webhooks\/payments\/\w{40,}$/);
    // The keys are stored encrypted, never as given.
    const stored = await db.query(
      'select secret_ciphertext, webhook_secret_ciphertext from app.payment_accounts where id = $1',
      [account.id],
    );
    expect(stored.rows[0].secret_ciphertext.toString('latin1')).not.toContain('secret-of-the-key');

    const shown = await qr();
    expect(shown).toMatchObject({ amount_paise: 50400 });
    expect(shown.upi).toContain('am=504.00');
    expect((await now()).payments[0]).toMatchObject({ status: 'pending', verification: 'none' });
    expect((await now()).due_paise).toBe(50400); // "the guest tapped Pay" is not money

    const hook = fake.pay(shown.qr);
    expect((await deliver(hook)).statusCode).toBe(200);
    const paid = await now();
    expect(paid).toMatchObject({ due_paise: 0, paid_paise: 50400 });
    expect(paid.payments[0]).toMatchObject({ status: 'succeeded', verification: 'gateway', is_excess: false });
    expect(fake.qrs.get(shown.qr)?.closed).toBe(true);
    const table = (await r.floor()).tables.find((t: { label: string }) => t.label === '1');
    expect(table.session).toBeNull();

    // The same event again, and another event about the same QR: nothing new.
    expect((await deliver(hook)).statusCode).toBe(200);
    expect((await deliver(fake.webhook(shown.qr))).statusCode).toBe(200);
    expect((await now()).payments).toHaveLength(1);
    const events = await db.query(
      'select count(*)::int as n from app.payment_webhook_events where payment_account_id = $1',
      [account.id],
    );
    expect(events.rows[0].n).toBe(2);
  });

  it('refuses a forged webhook, and stores nothing from it', async () => {
    const { fake, qr, deliver, now } = await withGateway();
    const shown = await qr();
    const hook = fake.pay(shown.qr);
    const forged = await deliver({ ...hook, headers: { ...hook.headers, 'x-fake-signature': 'f'.repeat(64) } });
    expect(forged.statusCode).toBe(401);
    const tampered = await deliver({ ...hook, body: Buffer.from(hook.body.toString().replace('qr_code', 'qr_codf')) });
    expect(tampered.statusCode).toBe(401);
    expect(
      (await server.app.inject({ method: 'POST', url: '/v1/webhooks/payments/nobody', payload: hook.body })).statusCode,
    ).toBe(404);
    expect((await now()).payments[0]?.status).toBe('pending');
  });

  it('finds the money when the webhook never comes, and closes a QR nobody paid', async () => {
    const { r, fake, bill, qr, now } = await withGateway();
    const shown = await qr();
    fake.pay(shown.qr); // the gateway has the money, but its webhook is lost
    await checkGatewayPayments(server.deps, '0 seconds');
    expect((await now()).due_paise).toBe(0);

    const second = await r.order('2', [['Paneer Tikka', 1]]);
    const other: Bill = (await ok(r.bill(second.session_id))).bills[0];
    const unpaid = await ok(r.till.post(`/bills/${other.id}/payment-qr`, { amount_paise: other.due_paise }));
    // "Check now" before the time is up: still waiting.
    await ok(r.till.post(`/payments/${unpaid.payment_id}/check`));
    await db.query(`update app.payments set created_at = now() - interval '11 minutes' where id = $1`, [
      unpaid.payment_id,
    ]);
    await checkGatewayPayments(server.deps, '0 seconds');
    const after = (await ok(r.till.get(`/bills/${other.id}`))).bill as Bill;
    expect(after.payments[0]).toMatchObject({ status: 'cancelled' });
    expect(after.due_paise).toBe(other.total_paise);
    const row = await db.query('select provider_order_id from app.payments where id = $1', [unpaid.payment_id]);
    expect(fake.qrs.get(row.rows[0].provider_order_id)?.closed).toBe(true);
    expect(bill.id).not.toBe(other.id);
  });

  it('keeps late, double and wrong-amount money apart, to be handed back', async () => {
    const { r, fake, bill, qr, deliver, now } = await withGateway();
    // Wrong amount: recorded, not counted, and the bill still asks for its money.
    const wrong = await qr();
    await deliver(fake.pay(wrong.qr, 50000));
    let seen = await now();
    expect(seen.due_paise).toBe(50400);
    expect(seen.payments.find((p) => p.amount_paise === 50000)).toMatchObject({
      status: 'succeeded',
      verification: 'gateway',
      is_excess: true,
    });
    expect(seen.payments.find((p) => p.id === wrong.payment_id)).toMatchObject({ status: 'failed' });

    // Late: the guest pays a QR after the cashier took cash for the whole bill.
    const late = await qr();
    await ok(r.till.post('/shifts', { opening_float_paise: 0 }));
    await ok(r.pay(bill.id, { method: 'cash', amount_paise: 50400, cash_tendered_paise: 50400 }));
    await deliver(fake.pay(late.qr));
    seen = await now();
    expect(seen).toMatchObject({ due_paise: 0, paid_paise: 50400 });
    expect(seen.payments.find((p) => p.id === late.payment_id)).toMatchObject({ status: 'succeeded', is_excess: true });

    // Paid twice on the same QR: the second one is extra too.
    const reopened = fake.qrs.get(late.qr);
    if (reopened) reopened.closed = false; // a gateway that let it through
    await deliver(fake.pay(late.qr));
    seen = await now();
    expect(seen.payments.filter((p) => p.is_excess)).toHaveLength(3);
    expect(seen.paid_paise).toBe(50400); // never more than the bill
    const { rows } = await db.query(
      `select count(*)::int as n from app.audit_logs where entity_id = $1 and action = 'payment.excess'`,
      [bill.id],
    );
    expect(rows[0].n).toBe(3);
  });
});

describe('the database refuses what the code must never do', () => {
  it('keeps an issued bill as it was, and money received as it was', async () => {
    const r = await restaurant();
    await ok(r.till.post('/shifts', { opening_float_paise: 0 }));
    const { session_id } = await r.order('1', [['Dal Makhani', 1]]);
    const bill: Bill = (await ok(r.bill(session_id))).bills[0];
    await expect(db.query('update app.bills set total_paise = 100 where id = $1', [bill.id])).rejects.toThrow(
      'ISSUED_BILL_IS_IMMUTABLE',
    );
    await expect(db.query(`update app.bill_items set quantity = 2 where bill_id = $1`, [bill.id])).rejects.toThrow(
      'ISSUED_BILL_IS_IMMUTABLE',
    );
    const payment = await ok(r.pay(bill.id, { method: 'upi', amount_paise: 10000 }));
    const paymentId = payment.bill.payments[0].id;
    await expect(db.query('update app.payments set amount_paise = 1 where id = $1', [paymentId])).rejects.toThrow(
      'RECEIVED_PAYMENT_IS_IMMUTABLE',
    );
    // "The customer tapped Pay" is never money received.
    await expect(
      db.query(
        `insert into app.payments (id, restaurant_id, branch_id, bill_id, method, status, amount_paise,
           idempotency_key, business_date, succeeded_at)
         values (gen_random_uuid(), $1, $2, $3, 'upi', 'succeeded', 100, gen_random_uuid(), current_date, now())`,
        [r.me.restaurant.id, r.branchId, bill.id],
      ),
    ).rejects.toThrow(/payments_check/);
    // A dish on a bill cannot be cancelled underneath it.
    await expect(
      db.query(
        `update app.order_items set cancelled_quantity = quantity, prep_status = 'cancelled'
         where id = (select order_item_id from app.bill_items where bill_id = $1)`,
        [bill.id],
      ),
    ).rejects.toThrow('ITEM_IS_ON_A_BILL');
  });
});
