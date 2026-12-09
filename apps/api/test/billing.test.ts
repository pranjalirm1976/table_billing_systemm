// Bills, payments and cash shifts. docs/architecture/04 §4.3, §4.7, §4.9; 05 §5.6; 07, Phase 6.
import type { Bill, BillPreview, Menu, SessionBills } from '@pos/contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
