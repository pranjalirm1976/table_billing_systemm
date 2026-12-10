// The reports. Each adds up bills, payments and orders directly, so a report is never out of
// date and the parts of one report always make its total. Business days are the restaurant's
// own (they start at 04:00 by default); only the GST report goes by the date on the document.
import type { Report, ReportCell, ReportColumn, ReportName, ReportSection } from '@pos/contracts';
import { type RawBuilder, sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import { found } from '../../http/errors.ts';

type Raw = Record<string, unknown>;
export type Range = { branchId: string; from: string; to: string };
type Branch = { name: string; timezone: string; day_start_hour: number };

const NUMBERS = new Set<ReportColumn['kind']>(['int', 'paise', 'percent', 'minutes', 'rating']);

const c = (key: string, label: string, kind: ReportColumn['kind'] = 'text'): ReportColumn => ({ key, label, kind });

function cell(value: unknown, kind: ReportColumn['kind']): ReportCell {
  if (value === null || value === undefined) return null;
  if (NUMBERS.has(kind)) return Number(value);
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/** Rows as the columns say, and a total of the columns named in `sum`. */
export function section(
  title: string,
  columns: ReportColumn[],
  raw: Raw[],
  options: { sum?: string[]; note?: string } = {},
): ReportSection {
  const rows = raw.map((r) => Object.fromEntries(columns.map((col) => [col.key, cell(r[col.key], col.kind)])));
  const result: ReportSection = { title, columns, rows };
  if (options.note) result.note = options.note;
  if (options.sum) {
    const first = columns[0]?.key ?? '';
    const total: Record<string, ReportCell> = { [first]: 'Total' };
    for (const key of options.sum) total[key] = rows.reduce((s, r) => s + Number(r[key] ?? 0), 0);
    result.total = total;
  }
  return result;
}

const run = async (tx: Tx, query: RawBuilder<Raw>) => (await query.execute(tx)).rows;

/** What an order item is worth before discount and tax, without what was taken back. */
const itemValue = sql`((oi.unit_price_paise + oi.modifiers_paise) * (oi.quantity - oi.cancelled_quantity))`;

async function branchOf(tx: Tx, branchId: string): Promise<Branch> {
  const row = await tx
    .selectFrom('branches')
    .where('id', '=', branchId)
    .select(['name', 'timezone', sql<number>`extract(hour from business_day_start)::int`.as('day_start_hour')])
    .executeTakeFirst();
  return found(row, 'This branch');
}

const REPORTS: Record<ReportName, { title: string; build: (tx: Tx, r: Range, b: Branch) => Promise<ReportSection[]> }> =
  {
    sales: { title: 'Sales', build: sales },
    items: { title: 'Dishes', build: items },
    hours: { title: 'Hours of the day', build: hours },
    tables: { title: 'Tables', build: tables },
    staff: { title: 'Staff', build: staff },
    payments: { title: 'Payments', build: payments },
    discounts: { title: 'Discounts', build: discounts },
    sources: { title: 'QR and waiter orders', build: sources },
    gst: { title: 'GST summary', build: gst },
    leakage: { title: 'Where money may leak', build: leakage },
    feedback: { title: 'Guest feedback', build: feedback },
  };

export async function buildReport(tx: Tx, name: ReportName, range: Range): Promise<Report> {
  const branch = await branchOf(tx, range.branchId);
  const { title, build } = REPORTS[name];
  return { name, title, branch: branch.name, from: range.from, to: range.to, sections: await build(tx, range, branch) };
}

// ── Sales ──

async function sales(tx: Tx, { branchId, from, to }: Range) {
  const rows = await run(
    tx,
    sql`
    select d.day::date::text as date,
      coalesce(x.bills, 0) as bills, coalesce(v.voided, 0) as voided,
      coalesce(x.items, 0) as items, coalesce(x.discount, 0) as discount, coalesce(x.taxable, 0) as taxable,
      coalesce(x.tax, 0) as tax, coalesce(x.round_off, 0) as round_off, coalesce(x.total, 0) as total,
      coalesce(cn.credited, 0) as credited, coalesce(x.total, 0) - coalesce(cn.credited, 0) as net
    from generate_series(${from}::date, ${to}::date, interval '1 day') d(day)
    left join (
      select business_date, count(*) as bills, sum(items_paise) as items, sum(discount_paise) as discount,
             sum(taxable_paise) as taxable, sum(tax_paise) as tax, sum(round_off_paise) as round_off,
             sum(total_paise) as total
      from app.bills where branch_id = ${branchId} and status = 'issued'
        and business_date between ${from} and ${to}
      group by business_date) x on x.business_date = d.day::date
    left join (
      select business_date, count(*) as voided from app.bills
      where branch_id = ${branchId} and status = 'void' and issued_at is not null
        and business_date between ${from} and ${to}
      group by business_date) v on v.business_date = d.day::date
    left join (
      select business_date, sum(total_paise) as credited from app.credit_notes
      where branch_id = ${branchId} and business_date between ${from} and ${to}
      group by business_date) cn on cn.business_date = d.day::date
    order by d.day`,
  );
  const money = ['items', 'discount', 'taxable', 'tax', 'round_off', 'total', 'credited', 'net'];
  return [
    section(
      'By day',
      [
        c('date', 'Day', 'date'),
        c('bills', 'Bills', 'int'),
        c('voided', 'Voided', 'int'),
        c('items', 'Dishes', 'paise'),
        c('discount', 'Discount', 'paise'),
        c('taxable', 'Taxable', 'paise'),
        c('tax', 'Tax', 'paise'),
        c('round_off', 'Round-off', 'paise'),
        c('total', 'Billed', 'paise'),
        c('credited', 'Credit notes', 'paise'),
        c('net', 'Net', 'paise'),
      ],
      rows,
      {
        sum: ['bills', 'voided', ...money],
        note: 'Bills by the day they were issued, without voided ones. Credit notes by the day they were issued, for any bill.',
      },
    ),
  ];
}

// ── Dishes ──

async function items(tx: Tx, { branchId, from, to }: Range) {
  const rows = await run(
    tx,
    sql`
    with sold as (
      select oi.variant_id, sum(bi.quantity) as quantity, sum(bi.gross_paise) as gross,
             sum(bi.discount_paise) as discount, sum(bi.taxable_paise) as taxable
      from app.bills b join app.bill_items bi on bi.bill_id = b.id
      join app.order_items oi on oi.id = bi.order_item_id
      where b.branch_id = ${branchId} and b.status = 'issued' and b.business_date between ${from} and ${to}
      group by oi.variant_id),
    taken_back as (
      select oi.variant_id, sum(x.quantity) as quantity
      from app.orders o join app.order_items oi on oi.order_id = o.id
      join app.order_item_cancellations x on x.order_item_id = oi.id
      where o.branch_id = ${branchId} and o.business_date between ${from} and ${to}
      group by oi.variant_id),
    credited as (
      select oi.variant_id, sum(ci.quantity) as quantity
      from app.credit_notes cn join app.credit_note_items ci on ci.credit_note_id = cn.id
      join app.bill_items bi on bi.id = ci.bill_item_id join app.order_items oi on oi.id = bi.order_item_id
      where cn.branch_id = ${branchId} and cn.business_date between ${from} and ${to}
      group by oi.variant_id),
    keys as (select variant_id from sold union select variant_id from taken_back union select variant_id from credited)
    select coalesce(mi.name, '(removed dish)') as dish,
           case when v.name = 'Regular' then null else v.name end as size,
           coalesce(mc.name, '') as category,
           coalesce(s.quantity, 0) as quantity, coalesce(s.gross, 0) as gross,
           coalesce(s.discount, 0) as discount, coalesce(s.taxable, 0) as taxable,
           coalesce(t.quantity, 0) as cancelled, coalesce(cr.quantity, 0) as credited
    from keys k
    left join sold s on s.variant_id = k.variant_id
    left join taken_back t on t.variant_id = k.variant_id
    left join credited cr on cr.variant_id = k.variant_id
    left join app.item_variants v on v.id = k.variant_id
    left join app.menu_items mi on mi.id = v.menu_item_id
    left join app.menu_categories mc on mc.id = mi.category_id
    order by coalesce(s.gross, 0) desc, dish`,
  );
  return [
    section(
      'By dish',
      [
        c('dish', 'Dish'),
        c('size', 'Size'),
        c('category', 'Category'),
        c('quantity', 'Sold', 'int'),
        c('gross', 'Price', 'paise'),
        c('discount', 'Discount', 'paise'),
        c('taxable', 'After discount', 'paise'),
        c('cancelled', 'Taken back before the bill', 'int'),
        c('credited', 'Given back after the bill', 'int'),
      ],
      rows,
      {
        sum: ['quantity', 'gross', 'discount', 'taxable', 'cancelled', 'credited'],
        note: 'Sold: on bills issued in these days. Taken back: from orders of these days. Given back: on credit notes of these days.',
      },
    ),
  ];
}

// ── Hours ──

async function hours(tx: Tx, { branchId, from, to }: Range, branch: Branch) {
  const rows = await run(
    tx,
    sql`
    with bills as (
      select extract(hour from issued_at at time zone ${branch.timezone})::int as hour,
             count(*) as bills, sum(total_paise) as total
      from app.bills where branch_id = ${branchId} and status = 'issued' and business_date between ${from} and ${to}
      group by 1),
    orders as (
      select extract(hour from placed_at at time zone ${branch.timezone})::int as hour, count(*) as orders
      from app.orders where branch_id = ${branchId} and status = 'confirmed' and business_date between ${from} and ${to}
      group by 1)
    select h.hour, lpad(h.hour::text, 2, '0') || ':00–' || lpad(((h.hour + 1) % 24)::text, 2, '0') || ':00' as hours,
           coalesce(o.orders, 0) as orders, coalesce(b.bills, 0) as bills, coalesce(b.total, 0) as total,
           case when b.bills > 0 then round(b.total::numeric / b.bills) else 0 end as average
    from generate_series(0, 23) h(hour)
    left join bills b on b.hour = h.hour left join orders o on o.hour = h.hour
    where b.hour is not null or o.hour is not null
    order by (h.hour - ${branch.day_start_hour} + 24) % 24`,
  );
  return [
    section(
      'By hour',
      [
        c('hours', 'Hours'),
        c('orders', 'Orders', 'int'),
        c('bills', 'Bills', 'int'),
        c('total', 'Billed', 'paise'),
        c('average', 'Average bill', 'paise'),
      ],
      rows,
      { sum: ['orders', 'bills', 'total'], note: 'Orders by when they were placed, bills by when they were issued.' },
    ),
  ];
}

// ── Tables ──

async function tables(tx: Tx, { branchId, from, to }: Range) {
  // A visit belongs to the table it started at, also after moving or joining.
  const rows = await run(
    tx,
    sql`
    with first_table as (
      select distinct on (st.session_id) st.session_id, st.table_id
      from app.table_session_tables st join app.table_sessions s on s.id = st.session_id
      where s.branch_id = ${branchId}
      order by st.session_id, st.attached_at, st.id),
    visits as (
      select ft.table_id, count(*) as visits, coalesce(sum(s.guest_count), 0) as guests,
             round(avg(extract(epoch from s.closed_at - s.opened_at) / 60)) as minutes
      from app.table_sessions s left join first_table ft on ft.session_id = s.id
      where s.branch_id = ${branchId} and s.status = 'closed' and s.business_date between ${from} and ${to}
      group by ft.table_id),
    billed as (
      select ft.table_id, count(*) as bills, sum(b.total_paise) as total
      from app.bills b left join first_table ft on ft.session_id = b.table_session_id
      where b.branch_id = ${branchId} and b.status = 'issued' and b.business_date between ${from} and ${to}
      group by ft.table_id),
    keys as (select table_id from visits union select table_id from billed)
    select coalesce(t.label, '(no table)') as table_label, coalesce(v.visits, 0) as visits,
           coalesce(v.guests, 0) as guests, v.minutes, coalesce(bl.bills, 0) as bills,
           coalesce(bl.total, 0) as total
    from keys k
    left join app.dining_tables t on t.id = k.table_id
    left join visits v on v.table_id is not distinct from k.table_id
    left join billed bl on bl.table_id is not distinct from k.table_id
    order by coalesce(bl.total, 0) desc, table_label`,
  );
  return [
    section(
      'By table',
      [
        c('table_label', 'Table'),
        c('visits', 'Visits', 'int'),
        c('guests', 'Guests', 'int'),
        c('minutes', 'Average stay', 'minutes'),
        c('bills', 'Bills', 'int'),
        c('total', 'Billed', 'paise'),
      ],
      rows,
      { sum: ['visits', 'guests', 'bills', 'total'], note: 'A visit counts for the table it started at.' },
    ),
  ];
}

// ── Staff ──

async function staff(tx: Tx, { branchId, from, to }: Range) {
  const rows = await run(
    tx,
    sql`
    with taken as (
      select o.created_by_staff_id as staff_id, count(distinct o.id) as orders, sum(${itemValue}) as ordered
      from app.orders o join app.order_items oi on oi.order_id = o.id
      where o.branch_id = ${branchId} and o.source = 'waiter' and o.status = 'confirmed'
        and o.business_date between ${from} and ${to}
      group by 1),
    issued as (
      select issued_by_staff_id as staff_id, count(*) as bills, sum(total_paise) as billed
      from app.bills where branch_id = ${branchId} and status = 'issued' and business_date between ${from} and ${to}
      group by 1),
    paid as (
      select recorded_by_staff_id as staff_id, count(*) as payments, sum(amount_paise) as received
      from app.payments where branch_id = ${branchId} and status = 'succeeded' and not is_excess
        and business_date between ${from} and ${to}
      group by 1),
    discounted as (
      select d.applied_by_staff_id as staff_id, sum(d.amount_paise) as discounts
      from app.bills b join app.bill_discounts d on d.bill_id = b.id
      where b.branch_id = ${branchId} and b.status = 'issued' and b.business_date between ${from} and ${to}
      group by 1),
    voided as (
      select voided_by_staff_id as staff_id, count(*) as voids from app.bills
      where branch_id = ${branchId} and status = 'void' and issued_at is not null
        and business_date between ${from} and ${to}
      group by 1),
    cancelled as (
      select x.cancelled_by_staff_id as staff_id, sum(x.quantity) as cancelled
      from app.orders o join app.order_items oi on oi.order_id = o.id
      join app.order_item_cancellations x on x.order_item_id = oi.id
      where o.branch_id = ${branchId} and o.business_date between ${from} and ${to}
      group by 1),
    keys as (
      select staff_id from taken union select staff_id from issued union select staff_id from paid
      union select staff_id from discounted union select staff_id from voided union select staff_id from cancelled)
    select coalesce(sm.display_name, 'Payment gateway') as person,
           coalesce(t.orders, 0) as orders, coalesce(t.ordered, 0) as ordered,
           coalesce(i.bills, 0) as bills, coalesce(i.billed, 0) as billed,
           coalesce(p.payments, 0) as payments, coalesce(p.received, 0) as received,
           coalesce(d.discounts, 0) as discounts, coalesce(v.voids, 0) as voids,
           coalesce(x.cancelled, 0) as cancelled
    from keys k
    left join app.staff_members sm on sm.id = k.staff_id
    left join taken t on t.staff_id is not distinct from k.staff_id
    left join issued i on i.staff_id is not distinct from k.staff_id
    left join paid p on p.staff_id is not distinct from k.staff_id
    left join discounted d on d.staff_id is not distinct from k.staff_id
    left join voided v on v.staff_id is not distinct from k.staff_id
    left join cancelled x on x.staff_id is not distinct from k.staff_id
    order by person`,
  );
  return [
    section(
      'By person',
      [
        c('person', 'Person'),
        c('orders', 'Orders taken', 'int'),
        c('ordered', 'Worth', 'paise'),
        c('bills', 'Bills issued', 'int'),
        c('billed', 'Billed', 'paise'),
        c('payments', 'Payments taken', 'int'),
        c('received', 'Received', 'paise'),
        c('discounts', 'Discounts given', 'paise'),
        c('voids', 'Bills voided', 'int'),
        c('cancelled', 'Dishes taken back', 'int'),
      ],
      rows,
      { sum: ['orders', 'ordered', 'bills', 'billed', 'payments', 'received', 'discounts', 'voids', 'cancelled'] },
    ),
  ];
}

// ── Payments ──

async function payments(tx: Tx, { branchId, from, to }: Range) {
  const methods = await run(
    tx,
    sql`
    with received as (
      select method, verification, is_excess, count(*) as payments, sum(amount_paise) as amount,
             sum(tip_paise) as tips
      from app.payments where branch_id = ${branchId} and status = 'succeeded'
        and business_date between ${from} and ${to}
      group by 1, 2, 3),
    returned as (
      select p.method, p.verification, p.is_excess, sum(f.amount_paise) as refunded
      from app.refunds f join app.payments p on p.id = f.payment_id
      where f.branch_id = ${branchId} and f.status not in ('failed', 'cancelled')
        and f.business_date between ${from} and ${to}
      group by 1, 2, 3),
    keys as (
      select method, verification, is_excess from received
      union select method, verification, is_excess from returned)
    select case k.method when 'cash' then 'Cash' when 'upi' then 'UPI' when 'card' then 'Card' else 'Other' end
             || case when k.method = 'upi' and k.verification = 'gateway' then ' (gateway)'
                     when k.method = 'upi' then ' (own QR)' else '' end
             || case when k.is_excess then ', paid twice or late' else '' end as method,
           coalesce(r.payments, 0) as payments, coalesce(r.amount, 0) as amount, coalesce(r.tips, 0) as tips,
           coalesce(f.refunded, 0) as refunded, coalesce(r.amount, 0) - coalesce(f.refunded, 0) as net
    from keys k
    left join received r on (r.method, r.verification, r.is_excess) = (k.method, k.verification, k.is_excess)
    left join returned f on (f.method, f.verification, f.is_excess) = (k.method, k.verification, k.is_excess)
    order by k.is_excess, k.method, k.verification`,
  );
  const drawers = await run(
    tx,
    sql`
    select d.name as device, sm.display_name as opened_by, s.opened_at, s.closed_at, s.opening_float_paise as float,
           s.expected_cash_paise as expected, s.counted_cash_paise as counted,
           s.counted_cash_paise - s.expected_cash_paise as difference
    from app.cash_shifts s join app.devices d on d.id = s.device_id
    join app.staff_members sm on sm.id = s.opened_by_staff_id
    join app.branches br on br.id = s.branch_id
    where s.branch_id = ${branchId}
      and app.business_date(s.opened_at, br.timezone, br.business_day_start) between ${from} and ${to}
    order by s.opened_at`,
  );
  return [
    section(
      'By method',
      [
        c('method', 'Method'),
        c('payments', 'Payments', 'int'),
        c('amount', 'Received', 'paise'),
        c('tips', 'Tips', 'paise'),
        c('refunded', 'Handed back', 'paise'),
        c('net', 'Kept', 'paise'),
      ],
      methods,
      {
        sum: ['payments', 'amount', 'tips', 'refunded', 'net'],
        note: 'Payments by the day they were taken, money handed back by the day it was handed back. Tips are not part of the bill.',
      },
    ),
    section(
      'Cash drawers',
      [
        c('device', 'Till'),
        c('opened_by', 'Opened by'),
        c('opened_at', 'Opened', 'time'),
        c('closed_at', 'Closed', 'time'),
        c('float', 'Float', 'paise'),
        c('expected', 'Expected', 'paise'),
        c('counted', 'Counted', 'paise'),
        c('difference', 'Difference', 'paise'),
      ],
      drawers,
      { sum: ['difference'] },
    ),
  ];
}

// ── Discounts ──

async function discounts(tx: Tx, { branchId, from, to }: Range) {
  const rows = await run(
    tx,
    sql`
    select b.business_date::text as date, b.doc_number as bill, d.reason,
           case when d.kind = 'percent' then (d.value / 100.0)::numeric(6, 2)::text || '%'
                else 'Rs ' || (d.value / 100.0)::numeric(12, 2)::text end as discount,
           d.amount_paise as amount, b.total_paise as total, a.display_name as given_by,
           m.display_name as approved_by
    from app.bills b join app.bill_discounts d on d.bill_id = b.id
    left join app.staff_members a on a.id = d.applied_by_staff_id
    left join app.staff_members m on m.id = d.approved_by_staff_id
    where b.branch_id = ${branchId} and b.status = 'issued' and b.business_date between ${from} and ${to}
    order by b.issued_at`,
  );
  return [
    section(
      'Each discount',
      [
        c('date', 'Day', 'date'),
        c('bill', 'Bill'),
        c('discount', 'Discount'),
        c('reason', 'Reason'),
        c('amount', 'Amount', 'paise'),
        c('total', 'Bill total', 'paise'),
        c('given_by', 'Given by'),
        c('approved_by', 'Manager'),
      ],
      rows,
      { sum: ['amount', 'total'] },
    ),
  ];
}

// ── QR and waiter ──

async function sources(tx: Tx, { branchId, from, to }: Range) {
  const rows = await run(
    tx,
    sql`
    with o as (
      select o.id, o.source, o.status, o.placed_at, o.decided_at,
             (select coalesce(sum(${itemValue}), 0) from app.order_items oi where oi.order_id = o.id) as value,
             (select coalesce(sum(oi.quantity - oi.cancelled_quantity), 0) from app.order_items oi
              where oi.order_id = o.id) as dishes
      from app.orders o
      where o.branch_id = ${branchId} and o.business_date between ${from} and ${to})
    select case source when 'qr' then 'Guests by QR' else 'Waiters and till' end as source,
           count(*) filter (where status = 'confirmed') as orders,
           coalesce(sum(dishes) filter (where status = 'confirmed'), 0) as dishes,
           coalesce(sum(value) filter (where status = 'confirmed'), 0) as value,
           count(*) filter (where status = 'rejected') as rejected,
           count(*) filter (where status = 'cancelled') as cancelled,
           round(avg(extract(epoch from decided_at - placed_at) / 60)
                 filter (where source = 'qr' and status = 'confirmed' and decided_at is not null)::numeric, 1)
             as minutes
    from o group by source order by source`,
  );
  return [
    section(
      'By who ordered',
      [
        c('source', 'Ordered by'),
        c('orders', 'Orders', 'int'),
        c('dishes', 'Dishes', 'int'),
        c('value', 'Worth', 'paise'),
        c('rejected', 'Not accepted', 'int'),
        c('cancelled', 'Taken back', 'int'),
        c('minutes', 'Minutes to accept', 'minutes'),
      ],
      rows,
      {
        sum: ['orders', 'dishes', 'value', 'rejected', 'cancelled'],
        note: 'Worth: menu prices, before discount and tax.',
      },
    ),
  ];
}

// ── GST ──

async function gst(tx: Tx, { branchId, from, to }: Range, branch: Branch) {
  // GST goes by the date printed on the document, not by the restaurant's business day.
  const docDate = (column: string) => sql`(${sql.ref(column)} at time zone ${branch.timezone})::date`;
  const inRange = sql`${docDate('b.issued_at')} between ${from}::date and ${to}::date`;
  const documents = await run(
    tx,
    sql`
    select case doc_type when 'tax_invoice' then 'Tax invoices' when 'bill_of_supply' then 'Bills of supply'
                         else 'Receipts' end as document,
           count(*) as count, sum(taxable_paise) as taxable, sum(tax_paise) as tax,
           sum(round_off_paise) as round_off, sum(total_paise) as total
    from app.bills b where b.branch_id = ${branchId} and b.status = 'issued' and ${inRange}
    group by doc_type
    union all
    select 'Credit notes (subtract)', count(*), coalesce(sum(taxable_paise), 0), coalesce(sum(tax_paise), 0),
           coalesce(sum(round_off_paise), 0), coalesce(sum(total_paise), 0)
    from app.credit_notes cn where cn.branch_id = ${branchId}
      and ${docDate('cn.issued_at')} between ${from}::date and ${to}::date
    having count(*) > 0`,
  );
  const rates = await run(
    tx,
    sql`
    with lines as (
      select case when b.buyer_gstin is null then 'B2C' else 'B2B' end as supply, t.component::text as component,
             t.rate_bps, t.taxable_paise as taxable, t.amount_paise as tax
      from app.bills b join app.bill_taxes t on t.bill_id = b.id
      where b.branch_id = ${branchId} and b.status = 'issued' and b.doc_type = 'tax_invoice' and ${inRange}
      union all
      select 'Credit notes', x.component, x.rate_bps, -x.taxable_paise, -x.amount_paise
      from app.credit_notes cn
      cross join lateral jsonb_to_recordset(cn.taxes)
        as x(component text, rate_bps int, taxable_paise bigint, amount_paise bigint)
      where cn.branch_id = ${branchId} and ${docDate('cn.issued_at')} between ${from}::date and ${to}::date)
    select supply, upper(component) as component, (rate_bps / 100.0)::numeric(6, 2) as rate,
           sum(taxable) as taxable, sum(tax) as tax
    from lines group by supply, component, rate_bps order by supply, rate_bps, component`,
  );
  const hsn = await run(
    tx,
    sql`
    select coalesce(bi.hsn_sac, '(none)') as hsn, sum(bi.quantity) as quantity, sum(bi.taxable_paise) as taxable
    from app.bills b join app.bill_items bi on bi.bill_id = b.id
    where b.branch_id = ${branchId} and b.status = 'issued' and b.doc_type = 'tax_invoice' and ${inRange}
    group by 1 order by 1`,
  );
  const series = await run(
    tx,
    sql`
    with docs as (
      select b.series_id, b.doc_seq, b.doc_number, b.status = 'void' as voided
      from app.bills b where b.branch_id = ${branchId} and b.issued_at is not null and ${inRange}
      union all
      select cn.series_id, cn.doc_seq, cn.doc_number, false
      from app.credit_notes cn where cn.branch_id = ${branchId}
        and ${docDate('cn.issued_at')} between ${from}::date and ${to}::date)
    select (array_agg(doc_number order by doc_seq))[1] as first, (array_agg(doc_number order by doc_seq desc))[1] as last,
           count(*) as count, count(*) filter (where voided) as voided
    from docs group by series_id order by first`,
  );
  const b2b = await run(
    tx,
    sql`
    select b.doc_number as bill, ${docDate('b.issued_at')}::text as date, b.buyer_gstin as gstin, b.buyer_name as buyer,
           b.taxable_paise as taxable, b.tax_paise as tax, b.total_paise as total
    from app.bills b where b.branch_id = ${branchId} and b.status = 'issued' and b.buyer_gstin is not null and ${inRange}
    order by b.issued_at`,
  );
  const money = ['taxable', 'tax'];
  return [
    section(
      'Documents',
      [
        c('document', 'Document'),
        c('count', 'Count', 'int'),
        c('taxable', 'Taxable', 'paise'),
        c('tax', 'Tax', 'paise'),
        c('round_off', 'Round-off', 'paise'),
        c('total', 'Total', 'paise'),
      ],
      documents,
      {
        note: 'By the date printed on the document. A bill issued after midnight belongs to the next calendar day here.',
      },
    ),
    section(
      'Tax by rate',
      [
        c('supply', 'Supply'),
        c('component', 'Tax'),
        c('rate', 'Rate %', 'percent'),
        c('taxable', 'Taxable', 'paise'),
        c('tax', 'Tax', 'paise'),
      ],
      rates,
      { sum: money, note: 'Tax invoices only. B2B: the guest gave a GSTIN. Credit notes are subtracted.' },
    ),
    section(
      'HSN and SAC',
      [c('hsn', 'HSN or SAC'), c('quantity', 'Quantity', 'int'), c('taxable', 'Taxable', 'paise')],
      hsn,
      { sum: ['quantity', 'taxable'], note: 'Tax is kept per rate on the bill, not per dish; see Tax by rate.' },
    ),
    section(
      'Numbers issued',
      [c('first', 'From'), c('last', 'To'), c('count', 'Issued', 'int'), c('voided', 'Voided', 'int')],
      series,
      { sum: ['count', 'voided'], note: 'Every number in each series, voided ones included.' },
    ),
    section(
      'B2B invoices',
      [
        c('bill', 'Number'),
        c('date', 'Date', 'date'),
        c('gstin', 'GSTIN'),
        c('buyer', 'Buyer'),
        c('taxable', 'Taxable', 'paise'),
        c('tax', 'Tax', 'paise'),
        c('total', 'Total', 'paise'),
      ],
      b2b,
      { sum: ['taxable', 'tax', 'total'] },
    ),
  ];
}

// ── Leakage ──

async function leakage(tx: Tx, { branchId, from, to }: Range) {
  const voids = await run(
    tx,
    sql`
    select b.doc_number as bill, b.voided_at, b.total_paise as total, b.void_reason as reason,
           sm.display_name as by,
           case when exists (select 1 from app.print_jobs j where j.entity_id = b.id and j.kind = 'bill')
                then 'Yes' else 'No' end as printed
    from app.bills b left join app.staff_members sm on sm.id = b.voided_by_staff_id
    where b.branch_id = ${branchId} and b.status = 'void' and b.issued_at is not null
      and b.business_date between ${from} and ${to}
    order by b.voided_at`,
  );
  const unpaid = await run(
    tx,
    sql`
    select a.created_at as closed_at,
           (select string_agg(t.label, ' + ' order by st.attached_at) from app.table_session_tables st
            join app.dining_tables t on t.id = st.table_id where st.session_id = s.id) as table_label,
           (a.after ->> 'due_paise')::bigint as due, (a.after ->> 'unbilled_items')::int as unbilled,
           a.after ->> 'reason' as reason, sm.display_name as by
    from app.audit_logs a join app.table_sessions s on s.id = a.entity_id
    left join app.staff_members sm on sm.id = a.actor_id
    where a.action = 'session.closed_unpaid' and s.branch_id = ${branchId}
      and s.business_date between ${from} and ${to}
    order by a.created_at`,
  );
  const late = await run(
    tx,
    sql`
    select x.created_at as at, oi.item_name as dish, x.quantity,
           x.quantity * (oi.unit_price_paise + oi.modifiers_paise) as value,
           case x.prep_status_at_cancel when 'preparing' then 'Being cooked' when 'ready' then 'Ready'
                else 'Served' end as stage,
           x.reason, c.display_name as by, m.display_name as approved_by
    from app.orders o join app.order_items oi on oi.order_id = o.id
    join app.order_item_cancellations x on x.order_item_id = oi.id
    left join app.staff_members c on c.id = x.cancelled_by_staff_id
    left join app.staff_members m on m.id = x.approved_by_staff_id
    where o.branch_id = ${branchId} and o.business_date between ${from} and ${to}
      and x.prep_status_at_cancel in ('preparing', 'ready', 'served')
    order by x.created_at`,
  );
  const reprints = await run(
    tx,
    sql`
    select b.doc_number as bill, count(*) as times, max(a.created_at) as last_at
    from app.audit_logs a join app.bills b on b.id = a.entity_id
    where a.action = 'bill.printed' and b.branch_id = ${branchId} and b.business_date between ${from} and ${to}
    group by b.id, b.doc_number order by max(a.created_at)`,
  );
  const credits = await run(
    tx,
    sql`
    select cn.doc_number as note, b.doc_number as bill, cn.issued_at, cn.total_paise as total,
           coalesce((select sum(f.amount_paise) from app.refunds f where f.credit_note_id = cn.id
                     and f.status not in ('failed', 'cancelled')), 0) as refunded,
           cn.reason, sm.display_name as by
    from app.credit_notes cn join app.bills b on b.id = cn.bill_id
    left join app.staff_members sm on sm.id = cn.issued_by_staff_id
    where cn.branch_id = ${branchId} and cn.business_date between ${from} and ${to}
    order by cn.issued_at`,
  );
  const drawers = await run(
    tx,
    sql`
    select d.name as device, s.closed_at, sm.display_name as closed_by, s.expected_cash_paise as expected,
           s.counted_cash_paise as counted, s.counted_cash_paise - s.expected_cash_paise as difference,
           s.closing_note as note
    from app.cash_shifts s join app.devices d on d.id = s.device_id
    left join app.staff_members sm on sm.id = s.closed_by_staff_id
    join app.branches br on br.id = s.branch_id
    where s.branch_id = ${branchId} and s.closed_at is not null
      and s.counted_cash_paise <> s.expected_cash_paise
      and app.business_date(s.closed_at, br.timezone, br.business_day_start) between ${from} and ${to}
    order by s.closed_at`,
  );
  return [
    section(
      'Bills voided',
      [
        c('bill', 'Bill'),
        c('voided_at', 'Voided', 'time'),
        c('total', 'Total', 'paise'),
        c('printed', 'Printed before'),
        c('reason', 'Reason'),
        c('by', 'By'),
      ],
      voids,
      { sum: ['total'] },
    ),
    section(
      'Tables closed without payment',
      [
        c('closed_at', 'Closed', 'time'),
        c('table_label', 'Table'),
        c('due', 'Still due', 'paise'),
        c('unbilled', 'Dishes not billed', 'int'),
        c('reason', 'Reason'),
        c('by', 'By'),
      ],
      unpaid,
      { sum: ['due', 'unbilled'] },
    ),
    section(
      'Dishes taken back after cooking started',
      [
        c('at', 'When', 'time'),
        c('dish', 'Dish'),
        c('quantity', 'Quantity', 'int'),
        c('value', 'Worth', 'paise'),
        c('stage', 'Stage'),
        c('reason', 'Reason'),
        c('by', 'By'),
        c('approved_by', 'Manager'),
      ],
      late,
      { sum: ['quantity', 'value'] },
    ),
    section(
      'Bills printed again',
      [c('bill', 'Bill'), c('times', 'Times', 'int'), c('last_at', 'Last', 'time')],
      reprints,
      { sum: ['times'] },
    ),
    section(
      'Credit notes',
      [
        c('note', 'Credit note'),
        c('bill', 'Against'),
        c('issued_at', 'Issued', 'time'),
        c('total', 'Total', 'paise'),
        c('refunded', 'Handed back', 'paise'),
        c('reason', 'Reason'),
        c('by', 'By'),
      ],
      credits,
      { sum: ['total', 'refunded'] },
    ),
    section(
      'Drawers that did not match',
      [
        c('device', 'Till'),
        c('closed_at', 'Closed', 'time'),
        c('closed_by', 'Closed by'),
        c('expected', 'Expected', 'paise'),
        c('counted', 'Counted', 'paise'),
        c('difference', 'Difference', 'paise'),
        c('note', 'Note'),
      ],
      drawers,
      { sum: ['difference'] },
    ),
  ];
}

// ── Feedback ──

async function feedback(tx: Tx, { branchId, from, to }: Range) {
  const inRange = sql`app.business_date(f.created_at, br.timezone, br.business_day_start) between ${from} and ${to}`;
  const stars = await run(
    tx,
    sql`
    select g.stars, count(f.id) as guests
    from generate_series(5, 1, -1) g(stars)
    left join (app.feedback f join app.branches br on br.id = f.branch_id)
      on f.rating = g.stars and f.branch_id = ${branchId} and ${inRange}
    group by g.stars order by g.stars desc`,
  );
  const comments = await run(
    tx,
    sql`
    select f.created_at as at,
           (select string_agg(t.label, ' + ' order by st.attached_at) from app.table_session_tables st
            join app.dining_tables t on t.id = st.table_id where st.session_id = f.table_session_id) as table_label,
           f.rating, f.comment
    from app.feedback f join app.branches br on br.id = f.branch_id
    where f.branch_id = ${branchId} and ${inRange}
    order by f.created_at desc limit 500`,
  );
  const count = stars.reduce((s, r) => s + Number(r.guests), 0);
  const average = count ? stars.reduce((s, r) => s + Number(r.stars) * Number(r.guests), 0) / count : null;
  return [
    section('Ratings', [c('stars', 'Stars', 'rating'), c('guests', 'Guests', 'int')], stars, {
      sum: ['guests'],
      note: average === null ? 'No ratings in these days.' : `Average ${average.toFixed(1)} of 5.`,
    }),
    section(
      'What guests wrote',
      [c('at', 'When', 'time'), c('table_label', 'Table'), c('rating', 'Stars', 'rating'), c('comment', 'Comment')],
      comments,
    ),
  ];
}
