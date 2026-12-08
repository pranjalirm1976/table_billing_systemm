-- 0003 · SaaS platform: plans, subscriptions, support.           Ships in Phase 1
-- app_platform (Super Admin) can read these tables and restaurant profiles.
-- It has no grants on orders, bills or customers.

create type app.subscription_status as enum
  ('trialing','active','past_due','restricted','cancelled');
create type app.billing_interval as enum ('month','year');

create table app.platform_admins (
  user_id    uuid primary key references app.users(id),
  level      text not null check (level in ('owner','support')),
  created_at timestamptz not null default now()
);

create table app.platform_sessions (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references app.platform_admins(user_id),
  token_hash bytea not null unique,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create table app.plans (
  id          uuid primary key default gen_random_uuid(),
  key         text not null,
  version     int  not null default 1,            -- a price change is a new version
  name        text not null,
  monthly_paise bigint not null check (monthly_paise >= 0),
  annual_paise  bigint not null check (annual_paise >= 0),
  is_public   boolean not null default true,
  created_at  timestamptz not null default now(),
  unique (key, version)
);

create table app.plan_entitlements (
  plan_id uuid not null references app.plans(id),
  key     text not null,                          -- 'qr_ordering', 'max_devices', ...
  value   jsonb not null,
  primary key (plan_id, key)
);

create table app.subscriptions (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references app.restaurants(id),
  plan_id       uuid not null references app.plans(id),
  status        app.subscription_status not null,
  interval      app.billing_interval,
  branch_quantity int not null default 1 check (branch_quantity > 0),
  current_period_start timestamptz not null default now(),
  current_period_end   timestamptz not null,
  grace_until   timestamptz,
  overrides     jsonb not null default '{}',      -- negotiated entitlements
  provider_subscription_id text unique,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  check (current_period_end > current_period_start)
);
create unique index subscriptions_one_current on app.subscriptions (restaurant_id)
  where status <> 'cancelled';
create index subscriptions_expiry_idx on app.subscriptions (current_period_end)
  where status in ('trialing','active','past_due');

create table app.subscription_payments (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  subscription_id uuid not null,
  amount_paise  bigint not null check (amount_paise > 0),
  tax_paise     bigint not null default 0 check (tax_paise >= 0),
  status        text not null check (status in ('pending','succeeded','failed','refunded')),
  method        text,
  provider_payment_id text unique,
  invoice_number text unique,
  period_start  timestamptz not null,
  period_end    timestamptz not null,
  recorded_by   uuid references app.platform_admins(user_id),
  created_at    timestamptz not null default now(),
  foreign key (restaurant_id, subscription_id)
    references app.subscriptions (restaurant_id, id)
);

create table app.support_tickets (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references app.restaurants(id),
  opened_by_staff_id uuid,
  subject       text not null,
  status        text not null default 'open' check (status in ('open','waiting','resolved')),
  priority      text not null default 'normal' check (priority in ('normal','urgent')),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  foreign key (restaurant_id, opened_by_staff_id)
    references app.staff_members (restaurant_id, id)
);

create table app.support_messages (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  ticket_id     uuid not null,
  from_platform boolean not null,
  author_name   text not null,
  body          text not null check (length(body) <= 5000),
  created_at    timestamptz not null default now(),
  foreign key (restaurant_id, ticket_id) references app.support_tickets (restaurant_id, id)
);

-- Support sees restaurant data only while the owner allows it, and it is audited.
create table app.support_access_grants (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  granted_by_staff_id uuid not null,
  admin_user_id uuid references app.platform_admins(user_id),
  reason        text not null,
  expires_at    timestamptz not null,
  revoked_at    timestamptz,
  created_at    timestamptz not null default now(),
  check (expires_at <= created_at + interval '24 hours'),
  foreign key (restaurant_id, granted_by_staff_id)
    references app.staff_members (restaurant_id, id)
);

-- Written by a nightly job: the platform sees activity, not sales detail.
create table app.platform_usage_daily (
  restaurant_id uuid not null references app.restaurants(id),
  usage_date    date not null,
  orders_count  int not null default 0,
  qr_orders_count int not null default 0,
  bills_count   int not null default 0,
  active_devices int not null default 0,
  primary key (restaurant_id, usage_date)
);

call app.protect_tenant_table('app.subscriptions');
call app.protect_tenant_table('app.subscription_payments');
call app.protect_tenant_table('app.support_tickets');
call app.protect_tenant_table('app.support_messages', can_update => false);
call app.protect_tenant_table('app.support_access_grants');
call app.protect_tenant_table('app.platform_usage_daily');

-- Restaurants read their subscription; only the platform and worker change it.
revoke insert, update on app.subscriptions, app.subscription_payments,
  app.platform_usage_daily from app_api;

do $$
declare t text;
begin
  foreach t in array array['restaurants','subscriptions','subscription_payments',
    'support_tickets','support_messages','support_access_grants','platform_usage_daily']
  loop
    execute format('create policy platform_access on app.%I to app_platform
                    using (true) with check (true)', t);
    execute format('grant select on app.%I to app_platform', t);
  end loop;
end $$;
grant update (status) on app.restaurants to app_platform;
grant insert, update on app.subscriptions, app.subscription_payments,
  app.support_tickets to app_platform;
grant insert on app.support_messages to app_platform;

alter table app.platform_admins enable row level security;
create policy platform_only on app.platform_admins for select to app_platform using (true);
grant select on app.platform_admins to app_platform;

alter table app.platform_sessions enable row level security;
create policy platform_only on app.platform_sessions to app_platform
  using (true) with check (true);
grant select, insert, update on app.platform_sessions to app_platform;

alter table app.plans enable row level security;
alter table app.plan_entitlements enable row level security;
create policy plans_read on app.plans for select using (true);
create policy entitlements_read on app.plan_entitlements for select using (true);
create policy plans_write on app.plans to app_platform using (true) with check (true);
create policy entitlements_write on app.plan_entitlements to app_platform
  using (true) with check (true);
grant select on app.plans, app.plan_entitlements to app_api, app_worker;
grant select, insert, update on app.plans, app.plan_entitlements to app_platform;

-- Sign-up may start one trial, and nothing else.
create function app.start_trial(p_days int default 14) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_restaurant uuid := app.current_restaurant_id();
begin
  if p_days not between 1 and 30 then raise exception 'INVALID_TRIAL_LENGTH'; end if;
  if exists (select 1 from app.subscriptions where restaurant_id = v_restaurant) then
    raise exception 'TRIAL_ALREADY_USED';
  end if;
  insert into app.subscriptions (restaurant_id, plan_id, status, current_period_end)
  select v_restaurant, p.id, 'trialing', now() + make_interval(days => p_days)
  from app.plans p where p.key = 'professional' order by p.version desc limit 1
  returning id into v_id;
  if v_id is null then raise exception 'NO_TRIAL_PLAN'; end if;
  return v_id;
end $$;
grant execute on function app.start_trial(int) to app_api;

-- Launch plans. Prices are a hypothesis (docs/architecture/01, section 1.7): change them
-- by adding a version, never by editing a row that customers are on.
with p as (
  insert into app.plans (key, name, monthly_paise, annual_paise) values
    ('basic',        'Basic',         69900,   699900),
    ('professional', 'Professional', 129900,  1299900),
    ('premium',      'Premium',      229900,  2299900)
  returning id, key
)
insert into app.plan_entitlements (plan_id, key, value)
select p.id, e.key, e.value::jsonb
from p join (values
  ('basic',        'max_devices',      '2'),
  ('basic',        'qr_ordering',      'false'),
  ('basic',        'kitchen_display',  'false'),
  ('basic',        'gateway_payments', 'false'),
  ('basic',        'all_reports',      'false'),
  ('professional', 'max_devices',      '8'),
  ('professional', 'qr_ordering',      'true'),
  ('professional', 'kitchen_display',  'true'),
  ('professional', 'gateway_payments', 'true'),
  ('professional', 'all_reports',      'true'),
  ('premium',      'max_devices',      '25'),
  ('premium',      'qr_ordering',      'true'),
  ('premium',      'kitchen_display',  'true'),
  ('premium',      'gateway_payments', 'true'),
  ('premium',      'all_reports',      'true')
) as e(plan_key, key, value) on e.plan_key = p.key;

-- After a password reset, everyone who used the old password is signed out everywhere.
create function app.revoke_user_sessions(p_user_id uuid) returns void
language sql security definer set search_path = '' as $$
  update app.staff_sessions s set revoked_at = now()
  from app.staff_members m
  where m.id = s.staff_id and m.user_id = p_user_id and s.device_id is null
    and s.revoked_at is null;
  update app.platform_sessions set revoked_at = now()
  where user_id = p_user_id and revoked_at is null;
$$;
grant execute on function app.revoke_user_sessions(uuid) to app_api;
