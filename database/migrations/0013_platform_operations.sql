-- 0013 · Running the platform: renewal reminders, onboarding, support access.   Ships in Phase 7
--
-- Super Admin (role app_platform) never reads a restaurant's orders, bills or customers. What it
-- may know comes through the functions below, each returning only what its screen needs.

-- Reminders at 7, 3 and 1 days before a plan ends, once each, to every owner. The worker queues
-- them and hands them to the mail service; a row without sent_at has not left yet.
create table app.reminders (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references app.restaurants(id),
  subscription_id uuid not null,
  kind          text not null check (kind in ('expiry_7','expiry_3','expiry_1')),
  period_end    timestamptz not null,
  to_email      text not null,
  subject       text not null,
  body          text not null,
  created_at    timestamptz not null default now(),
  sent_at       timestamptz,
  error         text check (length(error) <= 300),
  unique (subscription_id, kind, period_end, to_email),
  foreign key (restaurant_id, subscription_id) references app.subscriptions (restaurant_id, id)
);
create index reminders_unsent_idx on app.reminders (created_at) where sent_at is null;
call app.protect_tenant_table('app.reminders', can_update => false); -- the owner may read their own
revoke insert on app.reminders from app_api, app_worker;
create policy platform_reads on app.reminders for select to app_platform using (true);
grant select on app.reminders to app_platform;

create function app.queue_reminders(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path = '' as $$
declare v_count int;
begin
  insert into app.reminders (restaurant_id, subscription_id, kind, period_end, to_email, subject, body)
  select s.restaurant_id, s.id, k.kind, s.current_period_end, u.email,
         case when s.status = 'trialing' then 'Your free trial of ' else 'Your plan for ' end
           || r.name || ' ends in ' || k.days || case when k.days = 1 then ' day' else ' days' end,
         'Hello ' || u.full_name || E',\n\n'
           || case when s.status = 'trialing' then 'The free trial' else 'The ' || p.name || ' plan' end
           || ' of ' || r.name || ' ends on '
           || to_char(s.current_period_end at time zone 'Asia/Kolkata', 'FMDD Month YYYY') || E'.\n\n'
           || E'Billing, your reports and your data stay available after that. QR ordering, the kitchen\n'
           || E'screen and menu changes stop at the start of the next business day.\n\n'
           || E'To renew, reply to this email or open Settings, Subscription in the app.\n'
  from app.subscriptions s
  join app.restaurants r on r.id = s.restaurant_id and r.status = 'active'
  join app.plans p on p.id = s.plan_id
  join lateral (select case
      when s.current_period_end <= p_now + interval '1 day' then 'expiry_1'
      when s.current_period_end <= p_now + interval '3 days' then 'expiry_3'
      else 'expiry_7' end as kind,
    greatest(1, ceil(extract(epoch from s.current_period_end - p_now) / 86400))::int as days) k on true
  join app.staff_members m on m.restaurant_id = s.restaurant_id and m.status = 'active'
  join app.roles ro on ro.id = m.role_id and ro.key = 'owner'
  join app.users u on u.id = m.user_id
  where s.status in ('trialing', 'active')
    and s.current_period_end > p_now and s.current_period_end <= p_now + interval '7 days'
  on conflict do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end $$;

create function app.reminders_to_send(p_limit int default 50)
returns table (id uuid, to_email text, subject text, body text)
language sql stable security definer set search_path = '' as $$
  -- A plan renewed since the reminder was queued needs no reminder.
  select m.id, m.to_email, m.subject, m.body from app.reminders m
  join app.subscriptions s on s.id = m.subscription_id
  where m.sent_at is null and m.error is null
    and s.current_period_end = m.period_end and s.status in ('trialing', 'active')
  order by m.created_at limit p_limit
$$;
create function app.reminder_done(p_id uuid, p_error text default null) returns void
language sql security definer set search_path = '' as $$
  update app.reminders set sent_at = case when p_error is null then now() end, error = left(p_error, 300)
  where id = p_id
$$;
grant execute on function app.queue_reminders(timestamptz), app.reminders_to_send(int),
  app.reminder_done(uuid, text) to app_worker;

-- How far each restaurant has come, for onboarding: counts and dates, no sales; and whom to call.
create function app.onboarding()
returns table (restaurant_id uuid, tables int, dishes int, staff int, devices int,
               first_order_at timestamptz, first_bill_at timestamptz, last_order_at timestamptz,
               owner_name text, owner_email text, owner_phone text)
language sql stable security definer set search_path = '' as $$
  select r.id,
    (select count(*) from app.dining_tables t where t.restaurant_id = r.id and t.deleted_at is null)::int,
    (select count(*) from app.menu_items i where i.restaurant_id = r.id and i.deleted_at is null)::int,
    (select count(*) from app.staff_members m where m.restaurant_id = r.id and m.status = 'active')::int,
    (select count(*) from app.devices d where d.restaurant_id = r.id and d.revoked_at is null)::int,
    (select min(o.created_at) from app.orders o where o.restaurant_id = r.id),
    (select min(b.issued_at) from app.bills b where b.restaurant_id = r.id),
    (select max(o.created_at) from app.orders o where o.restaurant_id = r.id),
    o.full_name, o.email, o.phone
  from app.restaurants r
  left join lateral (
    select u.full_name, u.email, m.phone from app.staff_members m
    join app.roles ro on ro.id = m.role_id and ro.key = 'owner'
    join app.users u on u.id = m.user_id
    where m.restaurant_id = r.id and m.status = 'active'
    order by m.created_at limit 1) o on true
$$;
grant execute on function app.onboarding() to app_platform;

-- Super Admin reads back what Super Admin did; the restaurant's own entries stay private.
create policy platform_reads on app.audit_logs for select to app_platform using (actor_type = 'platform');
grant select on app.audit_logs to app_platform;

-- While the owner allows it, support sees the restaurant's recent history and devices, and
-- each look is written into the restaurant's own audit log.
create function app.support_view(p_restaurant uuid, p_admin uuid)
returns table (created_at timestamptz, actor text, action text, entity_type text, reason text)
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from app.support_access_grants g where g.restaurant_id = p_restaurant
                 and g.revoked_at is null and g.expires_at > now()
                 and (g.admin_user_id is null or g.admin_user_id = p_admin)) then
    raise exception 'NO_SUPPORT_ACCESS';
  end if;
  insert into app.audit_logs (restaurant_id, actor_type, actor_id, action, entity_type, entity_id)
  values (p_restaurant, 'platform', p_admin, 'support.viewed', 'restaurant', p_restaurant);
  return query
    select a.created_at, coalesce(m.display_name, a.actor_type), a.action, a.entity_type, a.reason
    from app.audit_logs a left join app.staff_members m on m.id = a.actor_id
    where a.restaurant_id = p_restaurant
    order by a.id desc limit 100;
end $$;
grant execute on function app.support_view(uuid, uuid) to app_platform;
