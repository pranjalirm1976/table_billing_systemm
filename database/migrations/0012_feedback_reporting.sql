-- 0012 · Guests' feedback, and a summary of each closed business day.   Ships in Phase 7
--
-- Reports add up bills, payments and orders directly, so they are always exact. The summary
-- serves what looks back over many days (the dashboard's last 30 days) and what may not read
-- bills at all (the platform's usage). It is rebuilt from scratch, never edited, so building a
-- day again is always safe; the worker rebuilds the last 7 closed days every hour.

create table app.feedback (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  table_session_id uuid not null,
  guest_session_id uuid not null,
  rating        int not null check (rating between 1 and 5),
  comment       text check (length(comment) <= 1000),
  created_at    timestamptz not null default now(),
  unique (table_session_id, guest_session_id),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id),
  foreign key (restaurant_id, table_session_id) references app.table_sessions (restaurant_id, id),
  foreign key (restaurant_id, guest_session_id) references app.guest_sessions (restaurant_id, id)
);
create index feedback_branch_idx on app.feedback (branch_id, created_at);

create table app.daily_branch_summary (
  restaurant_id uuid not null,
  branch_id     uuid not null,
  business_date date not null,
  bills_count   int not null,                     -- issued and not voided
  voided_count  int not null,
  orders_count  int not null,                     -- confirmed
  qr_orders_count int not null,
  guests_count  int not null,                     -- of visits that ended
  items_paise   bigint not null,
  discount_paise bigint not null,
  taxable_paise bigint not null,
  tax_paise     bigint not null,
  round_off_paise bigint not null,
  total_paise   bigint not null,
  credit_notes_paise bigint not null,             -- issued that day, for any bill
  paid_by_method jsonb not null,                  -- {"cash": paise, ...}: received less refunded
  excess_paise  bigint not null,                  -- paid twice or late, less handed back
  by_hour       jsonb not null,                   -- {"13": paise}: bill totals by issue hour
  built_at      timestamptz not null default now(),
  primary key (branch_id, business_date),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id)
);

call app.protect_tenant_table('app.feedback', can_update => false);
call app.protect_tenant_table('app.daily_branch_summary', can_update => false);
revoke insert on app.daily_branch_summary from app_api, app_worker;
create index orders_date_idx on app.orders (branch_id, business_date);
create index credit_notes_date_idx on app.credit_notes (branch_id, business_date);
create index refunds_date_idx on app.refunds (branch_id, business_date);
create index cancellations_item_idx on app.order_item_cancellations (order_item_id);

-- One branch, one day. Only days that are over: today is read live.
create function app.build_day(p_branch uuid, p_date date) returns void
language plpgsql security definer set search_path = '' as $$
declare v_branch app.branches;
begin
  select * into v_branch from app.branches where id = p_branch;
  if v_branch.id is null
     or p_date >= app.business_date(now(), v_branch.timezone, v_branch.business_day_start) then
    return;
  end if;
  delete from app.daily_branch_summary where branch_id = p_branch and business_date = p_date;
  insert into app.daily_branch_summary (
    restaurant_id, branch_id, business_date, bills_count, voided_count, orders_count,
    qr_orders_count, guests_count, items_paise, discount_paise, taxable_paise, tax_paise,
    round_off_paise, total_paise, credit_notes_paise, paid_by_method, excess_paise, by_hour)
  select v_branch.restaurant_id, p_branch, p_date,
    (select count(*) from app.bills b where b.branch_id = p_branch and b.business_date = p_date and b.status = 'issued'),
    (select count(*) from app.bills b where b.branch_id = p_branch and b.business_date = p_date and b.status = 'void'
       and b.issued_at is not null),
    (select count(*) from app.orders o where o.branch_id = p_branch and o.business_date = p_date and o.status = 'confirmed'),
    (select count(*) from app.orders o where o.branch_id = p_branch and o.business_date = p_date and o.status = 'confirmed'
       and o.source = 'qr'),
    (select coalesce(sum(s.guest_count), 0) from app.table_sessions s where s.branch_id = p_branch
       and s.business_date = p_date and s.status = 'closed'),
    b.items, b.discount, b.taxable, b.tax, b.round_off, b.total,
    (select coalesce(sum(c.total_paise), 0) from app.credit_notes c where c.branch_id = p_branch and c.business_date = p_date),
    (select coalesce(jsonb_object_agg(m.method, m.paise), '{}') from (
       select x.method, sum(x.paise)::bigint as paise from (
         select p.method::text, p.amount_paise as paise from app.payments p
         where p.branch_id = p_branch and p.business_date = p_date and p.status = 'succeeded' and not p.is_excess
         union all
         select p.method::text, -f.amount_paise from app.refunds f join app.payments p on p.id = f.payment_id
         where f.branch_id = p_branch and f.business_date = p_date and f.status not in ('failed', 'cancelled')
           and not p.is_excess) x
       group by x.method) m),
    (select coalesce(sum(x.paise), 0) from (
       select p.amount_paise as paise from app.payments p
       where p.branch_id = p_branch and p.business_date = p_date and p.status = 'succeeded' and p.is_excess
       union all
       select -f.amount_paise from app.refunds f join app.payments p on p.id = f.payment_id
       where f.branch_id = p_branch and f.business_date = p_date and f.status not in ('failed', 'cancelled')
         and p.is_excess) x),
    (select coalesce(jsonb_object_agg(h.hour, h.paise), '{}') from (
       select extract(hour from b.issued_at at time zone v_branch.timezone)::int::text as hour,
              sum(b.total_paise)::bigint as paise
       from app.bills b where b.branch_id = p_branch and b.business_date = p_date and b.status = 'issued'
       group by 1) h)
  from (
    select coalesce(sum(items_paise), 0) as items, coalesce(sum(discount_paise), 0) as discount,
           coalesce(sum(taxable_paise), 0) as taxable, coalesce(sum(tax_paise), 0) as tax,
           coalesce(sum(round_off_paise), 0) as round_off, coalesce(sum(total_paise), 0) as total
    from app.bills where branch_id = p_branch and business_date = p_date and status = 'issued') b;
end $$;

-- Every branch, the last p_days closed days. Also what the platform may see: activity, no sales.
create function app.build_summaries(p_days int default 7) returns int
language plpgsql security definer set search_path = '' as $$
declare v_branch app.branches; v_today date; v_day date; v_count int := 0;
begin
  for v_branch in select * from app.branches loop
    v_today := app.business_date(now(), v_branch.timezone, v_branch.business_day_start);
    for v_day in select generate_series(v_today - p_days, v_today - 1, interval '1 day')::date loop
      perform app.build_day(v_branch.id, v_day);
      v_count := v_count + 1;
    end loop;
  end loop;
  insert into app.platform_usage_daily (restaurant_id, usage_date, orders_count, qr_orders_count, bills_count,
                                        active_devices)
  select s.restaurant_id, s.business_date, sum(s.orders_count), sum(s.qr_orders_count), sum(s.bills_count),
    (select count(*) from app.devices d where d.restaurant_id = s.restaurant_id
       and d.last_seen_at >= s.business_date and d.last_seen_at < s.business_date + 1)
  from app.daily_branch_summary s
  where s.business_date >= (now() at time zone 'Asia/Kolkata')::date - p_days - 1
  group by s.restaurant_id, s.business_date
  on conflict (restaurant_id, usage_date) do update set
    orders_count = excluded.orders_count, qr_orders_count = excluded.qr_orders_count,
    bills_count = excluded.bills_count, active_devices = excluded.active_devices;
  return v_count;
end $$;
grant execute on function app.build_day(uuid, date), app.build_summaries(int) to app_worker;
