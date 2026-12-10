// The owner's dashboard answers four questions, in this order: how is today compared with the
// same weekday last week, what needs attention now, what is selling, where may money leak.
// Today is read live; the 30 days before come from the daily summaries where they exist.
import type { Dashboard, DashboardDay } from '@pos/contracts';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import { found } from '../../http/errors.ts';

const n = (v: unknown) => Number(v ?? 0);

export async function loadDashboard(tx: Tx, branchId: string): Promise<Dashboard> {
  const clock = found(
    (
      await sql<{ today: string; day_start: Date }>`
      select app.business_date(now(), timezone, business_day_start)::text as today,
             (app.business_date(now(), timezone, business_day_start) + business_day_start) at time zone timezone
               as day_start
      from app.branches where id = ${branchId}`.execute(tx)
    ).rows[0],
    'This branch',
  );
  const { today } = clock;

  /** A business day up to `until`: today now, or last week at this same time. */
  const day = async (date: string, until: string): Promise<DashboardDay> => {
    const row = (
      await sql<Record<string, string>>`
      select
        (select coalesce(sum(total_paise), 0) from app.bills where branch_id = ${branchId} and status = 'issued'
           and business_date = ${date}::date and issued_at <= ${until}::timestamptz) as total_paise,
        (select count(*) from app.bills where branch_id = ${branchId} and status = 'issued'
           and business_date = ${date}::date and issued_at <= ${until}::timestamptz) as bills,
        (select count(*) from app.orders where branch_id = ${branchId} and status = 'confirmed'
           and business_date = ${date}::date and placed_at <= ${until}::timestamptz) as orders,
        (select count(*) from app.orders where branch_id = ${branchId} and status = 'confirmed' and source = 'qr'
           and business_date = ${date}::date and placed_at <= ${until}::timestamptz) as qr_orders,
        (select coalesce(sum(guest_count), 0) from app.table_sessions where branch_id = ${branchId}
           and status in ('open', 'billing', 'closed') and business_date = ${date}::date
           and opened_at <= ${until}::timestamptz) as guests,
        (select coalesce(sum(amount_paise), 0) from app.payments where branch_id = ${branchId}
           and status = 'succeeded' and not is_excess and business_date = ${date}::date
           and created_at <= ${until}::timestamptz)
        - (select coalesce(sum(f.amount_paise), 0) from app.refunds f join app.payments p on p.id = f.payment_id
           where f.branch_id = ${branchId} and f.status not in ('failed', 'cancelled') and not p.is_excess
             and f.business_date = ${date}::date and f.created_at <= ${until}::timestamptz) as paid_paise`.execute(tx)
    ).rows[0];
    return {
      total_paise: n(row?.total_paise),
      bills: n(row?.bills),
      orders: n(row?.orders),
      qr_orders: n(row?.qr_orders),
      guests: n(row?.guests),
      paid_paise: n(row?.paid_paise),
    };
  };
  const now = (await sql<{ now: Date }>`select now() as now`.execute(tx)).rows[0]?.now ?? new Date();
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  const lastWeekDate =
    (await sql<{ d: string }>`select (${today}::date - 7)::text as d`.execute(tx)).rows[0]?.d ?? today;

  const days = await sql<{ date: string; total_paise: string; bills: string }>`
    with days as (select generate_series(${today}::date - 30, ${today}::date - 1, interval '1 day')::date as d),
    live as (
      select business_date, sum(total_paise) as total, count(*) as bills from app.bills
      where branch_id = ${branchId} and status = 'issued'
        and business_date between ${today}::date - 30 and ${today}::date - 1
        and business_date not in (select business_date from app.daily_branch_summary where branch_id = ${branchId})
      group by business_date)
    select days.d::text as date, coalesce(s.total_paise, l.total, 0) as total_paise,
           coalesce(s.bills_count, l.bills, 0) as bills
    from days
    left join app.daily_branch_summary s on s.branch_id = ${branchId} and s.business_date = days.d
    left join live l on l.business_date = days.d
    order by days.d`.execute(tx);

  const attention = (
    await sql<Record<string, string>>`
    select
      (select count(*) from app.orders where branch_id = ${branchId} and status = 'pending_approval') as waiting_orders,
      (select count(*) from app.service_requests where branch_id = ${branchId} and resolved_at is null) as open_calls,
      (select count(*) from app.print_jobs j where j.branch_id = ${branchId} and j.status = 'failed'
         and j.created_at > now() - interval '12 hours'
         and not exists (select 1 from app.print_jobs k where k.printer_id = j.printer_id and k.kind = j.kind
                         and k.entity_id = j.entity_id and k.copy_no > j.copy_no)) as failed_prints,
      (select count(*) from app.cash_shifts s join app.branches br on br.id = s.branch_id
         where s.branch_id = ${branchId} and s.closed_at is null
           and app.business_date(s.opened_at, br.timezone, br.business_day_start) < ${today}::date) as old_drawers,
      (select coalesce(sum(greatest(app.bill_credited(b.id) + app.bill_paid_net(b.id) - b.total_paise, 0)), 0)
         from app.bills b where b.branch_id = ${branchId} and b.status = 'issued'
           and exists (select 1 from app.credit_notes c where c.bill_id = b.id))
      + (select coalesce(sum(p.amount_paise + p.tip_paise - coalesce((select sum(f.amount_paise) from app.refunds f
                  where f.payment_id = p.id and f.status not in ('failed', 'cancelled')), 0)), 0)
         from app.payments p where p.branch_id = ${branchId} and p.status = 'succeeded' and p.is_excess)
        as owed_back,
      (select count(*) from app.table_sessions where branch_id = ${branchId} and status in ('open', 'billing'))
        as open_tables,
      (select coalesce(sum(guest_count), 0) from app.table_sessions where branch_id = ${branchId}
         and status in ('open', 'billing')) as guests_now,
      (select coalesce(sum((oi.unit_price_paise + oi.modifiers_paise) * (oi.quantity - oi.cancelled_quantity)), 0)
         from app.table_sessions s join app.orders o on o.table_session_id = s.id and o.status = 'confirmed'
         join app.order_items oi on oi.order_id = o.id
         where s.branch_id = ${branchId} and s.status = 'open') as running`.execute(tx)
  ).rows[0];

  const unpaid = await sql<{ id: string; number: string; table_label: string | null; due_paise: string }>`
    select b.id, b.doc_number as number, v.due_paise,
           (select string_agg(t.label, ' + ' order by st.attached_at) from app.table_session_tables st
            join app.dining_tables t on t.id = st.table_id
            where st.session_id = s.id and st.released_at is null) as table_label
    from app.bills b join app.v_bill_balance v on v.bill_id = b.id
    join app.table_sessions s on s.id = b.table_session_id
    where b.branch_id = ${branchId} and v.due_paise > 0 and s.status in ('open', 'billing')
    order by b.issued_at limit 20`.execute(tx);

  const selling = await sql<{ name: string; quantity: string; paise: string }>`
    select oi.item_name as name, sum(oi.quantity - oi.cancelled_quantity) as quantity,
           sum((oi.unit_price_paise + oi.modifiers_paise) * (oi.quantity - oi.cancelled_quantity)) as paise
    from app.orders o join app.order_items oi on oi.order_id = o.id
    where o.branch_id = ${branchId} and o.status = 'confirmed' and o.business_date = ${today}::date
    group by oi.item_name having sum(oi.quantity - oi.cancelled_quantity) > 0
    order by 2 desc, 3 desc limit 5`.execute(tx);

  const leaking = (
    await sql<Record<string, string>>`
    select
      (select count(*) from app.bills where branch_id = ${branchId} and status = 'void' and issued_at is not null
         and business_date = ${today}::date) as voids,
      (select coalesce(sum(total_paise), 0) from app.bills where branch_id = ${branchId} and status = 'void'
         and issued_at is not null and business_date = ${today}::date) as voids_paise,
      (select coalesce(sum(discount_paise), 0) from app.bills where branch_id = ${branchId} and status = 'issued'
         and business_date = ${today}::date) as discounts_paise,
      (select count(*) from app.orders o join app.order_items oi on oi.order_id = o.id
         join app.order_item_cancellations x on x.order_item_id = oi.id
         where o.branch_id = ${branchId} and o.business_date = ${today}::date
           and x.prep_status_at_cancel in ('preparing', 'ready', 'served')) as cancelled_after_start,
      (select coalesce(sum(x.quantity * (oi.unit_price_paise + oi.modifiers_paise)), 0)
         from app.orders o join app.order_items oi on oi.order_id = o.id
         join app.order_item_cancellations x on x.order_item_id = oi.id
         where o.branch_id = ${branchId} and o.business_date = ${today}::date
           and x.prep_status_at_cancel in ('preparing', 'ready', 'served')) as cancelled_after_start_paise,
      (select count(*) from app.audit_logs a join app.table_sessions s on s.id = a.entity_id
         where a.action = 'session.closed_unpaid' and s.branch_id = ${branchId}
           and s.business_date = ${today}::date) as unpaid_closes,
      (select coalesce(sum(total_paise), 0) from app.credit_notes where branch_id = ${branchId}
         and business_date = ${today}::date) as credit_notes_paise,
      (select count(*) from app.audit_logs a join app.bills b on b.id = a.entity_id
         where a.action = 'bill.printed' and b.branch_id = ${branchId}
           and a.created_at >= ${clock.day_start}::timestamptz) as reprints`.execute(tx)
  ).rows[0];

  const recent = await sql<{ id: string; at: Date; method: string; amount_paise: string; table_label: string | null }>`
    select p.id, coalesce(p.succeeded_at, p.created_at) as at, p.method::text as method, p.amount_paise,
           (select string_agg(t.label, ' + ' order by st.attached_at) from app.table_session_tables st
            join app.dining_tables t on t.id = st.table_id where st.session_id = b.table_session_id) as table_label
    from app.payments p join app.bills b on b.id = p.bill_id
    where p.branch_id = ${branchId} and p.status = 'succeeded'
    order by coalesce(p.succeeded_at, p.created_at) desc limit 8`.execute(tx);

  return {
    business_date: today,
    today: await day(today, now.toISOString()),
    last_week: await day(lastWeekDate, weekAgo.toISOString()),
    days: days.rows.map((d) => ({ date: d.date, total_paise: n(d.total_paise), bills: n(d.bills) })),
    attention: {
      waiting_orders: n(attention?.waiting_orders),
      open_calls: n(attention?.open_calls),
      failed_prints: n(attention?.failed_prints),
      unpaid_bills: unpaid.rows.map((b) => ({
        id: b.id,
        number: b.number,
        table: b.table_label,
        due_paise: n(b.due_paise),
      })),
      old_drawers: n(attention?.old_drawers),
      owed_back_paise: n(attention?.owed_back),
    },
    open_tables: n(attention?.open_tables),
    guests_now: n(attention?.guests_now),
    running_paise: n(attention?.running),
    selling: selling.rows.map((s) => ({ name: s.name, quantity: n(s.quantity), paise: n(s.paise) })),
    leaking: {
      voids: n(leaking?.voids),
      voids_paise: n(leaking?.voids_paise),
      discounts_paise: n(leaking?.discounts_paise),
      cancelled_after_start: n(leaking?.cancelled_after_start),
      cancelled_after_start_paise: n(leaking?.cancelled_after_start_paise),
      unpaid_closes: n(leaking?.unpaid_closes),
      credit_notes_paise: n(leaking?.credit_notes_paise),
      reprints: n(leaking?.reprints),
    },
    recent_payments: recent.rows.map((p) => ({
      id: p.id,
      at: p.at.toISOString(),
      method: p.method,
      amount_paise: n(p.amount_paise),
      table: p.table_label,
    })),
  };
}
