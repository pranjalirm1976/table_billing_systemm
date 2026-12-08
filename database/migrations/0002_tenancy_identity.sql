-- 0002 · Restaurants, branches, staff, roles, devices, sessions.  Ships in Phase 1
-- Composite keys: every parent has UNIQUE (restaurant_id, id) and every child
-- references both columns. Foreign-key checks bypass RLS, so a plain FK would let
-- Restaurant A's row point at Restaurant B's. The composite one cannot.

create type app.restaurant_status as enum ('active','suspended','closed');
create type app.gst_scheme        as enum ('regular','composition','unregistered');
create type app.qr_approval_mode  as enum ('approve_all','approve_first','auto');
create type app.staff_status      as enum ('invited','active','disabled');
create type app.device_kind       as enum ('pos','waiter','kds','print_agent');

create table app.restaurants (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(name) between 1 and 120),
  slug        text not null unique check (slug ~ '^[a-z0-9-]{3,60}$'),
  status      app.restaurant_status not null default 'active',
  currency    char(3) not null default 'INR',
  logo_path   text,
  brand       jsonb not null default '{}',
  prices_include_tax boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- One GSTIN covers every branch in a state, so this is separate from branches.
create table app.tax_registrations (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references app.restaurants(id),
  scheme        app.gst_scheme not null,
  gstin         text check (gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]{3}$'),
  legal_name    text not null,
  state_code    char(2) not null check (state_code ~ '^[0-9]{2}$'),
  is_union_territory boolean not null default false,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (restaurant_id, gstin),
  check ((scheme = 'unregistered') = (gstin is null))
);

create table app.branches (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references app.restaurants(id),
  tax_registration_id uuid not null,
  name          text not null,
  address       text,
  phone         text,
  fssai_number  text check (fssai_number ~ '^[0-9]{14}$'),
  timezone      text not null default 'Asia/Kolkata',
  business_day_start time not null default '04:00',
  qr_ordering_enabled boolean not null default false,
  qr_paused_until     timestamptz,
  qr_approval_mode    app.qr_approval_mode not null default 'approve_first',
  qr_max_order_paise  bigint not null default 1000000 check (qr_max_order_paise > 0),
  upi_vpa       text,
  settings      jsonb not null default '{}',
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (restaurant_id, name),
  foreign key (restaurant_id, tax_registration_id)
    references app.tax_registrations (restaurant_id, id)
);

-- People with an email login. id equals Supabase auth.users.id.
create table app.users (
  id         uuid primary key,
  email      text not null,
  full_name  text not null,
  created_at timestamptz not null default now()
);
-- Not unique: Supabase Auth decides who owns an address. If an account is deleted and
-- made again there, the new person must not be locked out by the old row here.
create index users_email_idx on app.users (email);

create table app.permissions (
  key         text primary key,
  description text not null
);

create table app.roles (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references app.restaurants(id),
  key           text not null,
  name          text not null,
  is_system     boolean not null default false,
  max_discount_bps int not null default 0 check (max_discount_bps between 0 and 10000),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (restaurant_id, key)
);

create table app.role_permissions (
  restaurant_id  uuid not null,
  role_id        uuid not null,
  permission_key text not null references app.permissions(key),
  primary key (role_id, permission_key),
  foreign key (restaurant_id, role_id) references app.roles (restaurant_id, id)
);

-- Waiters and cooks usually have no email: user_id is empty and they use a PIN.
create table app.staff_members (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references app.restaurants(id),
  user_id       uuid references app.users(id),
  role_id       uuid not null,
  display_name  text not null,
  phone         text,
  pin_hash      text,                             -- argon2id + server-side pepper
  pin_failed_count int not null default 0,
  pin_locked_until timestamptz,
  invited_email text check (invited_email = lower(invited_email)),
  status        app.staff_status not null default 'active',
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (restaurant_id, user_id),
  foreign key (restaurant_id, role_id) references app.roles (restaurant_id, id),
  check (status <> 'invited' or (invited_email is not null and user_id is null))
);
create unique index staff_members_invite_key on app.staff_members (restaurant_id, invited_email)
  where invited_email is not null;
create index staff_members_invited_idx on app.staff_members (invited_email)
  where status = 'invited';
create index staff_members_user_idx on app.staff_members (user_id) where user_id is not null;

create table app.staff_branches (
  restaurant_id uuid not null,
  staff_id      uuid not null,
  branch_id     uuid not null,
  primary key (staff_id, branch_id),
  foreign key (restaurant_id, staff_id)  references app.staff_members (restaurant_id, id),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id)
);

-- A PIN works only on an enrolled device. series_code gives each billing terminal
-- its own invoice series, which is what later makes offline billing possible.
create table app.devices (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  kind          app.device_kind not null,
  name          text not null,
  secret_hash   bytea not null unique,
  series_code   text check (series_code ~ '^[A-Z0-9]{1,4}$'),
  last_seen_at  timestamptz,
  revoked_at    timestamptz,
  created_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id)
);
create unique index devices_series_key on app.devices (restaurant_id, series_code)
  where series_code is not null;                  -- never reused, even after revocation
create index devices_heartbeat_idx on app.devices (branch_id, last_seen_at)
  where revoked_at is null;

-- The owner reads a short code out loud; the new device types it in. Single use.
create table app.device_enrolment_codes (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  code_hash     bytea not null unique,
  kind          app.device_kind not null,
  name          text not null check (length(name) between 1 and 60),
  created_by_staff_id uuid not null,
  expires_at    timestamptz not null,
  used_at       timestamptz,
  created_at    timestamptz not null default now(),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id),
  foreign key (restaurant_id, created_by_staff_id)
    references app.staff_members (restaurant_id, id)
);

create table app.staff_sessions (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  staff_id      uuid not null,
  device_id     uuid,
  token_hash    bytea not null unique,            -- sha256 of a random 256-bit token
  expires_at    timestamptz not null,
  revoked_at    timestamptz,
  created_at    timestamptz not null default now(),
  foreign key (restaurant_id, staff_id)  references app.staff_members (restaurant_id, id),
  foreign key (restaurant_id, device_id) references app.devices (restaurant_id, id)
);
create index staff_sessions_staff_idx on app.staff_sessions (staff_id) where revoked_at is null;

call app.protect_tenant_table('app.restaurants', 'id');
call app.protect_tenant_table('app.tax_registrations');
call app.protect_tenant_table('app.branches');
call app.protect_tenant_table('app.roles');
call app.protect_tenant_table('app.role_permissions', can_update => false, can_delete => true);
call app.protect_tenant_table('app.staff_members');
call app.protect_tenant_table('app.staff_branches', can_update => false, can_delete => true);
call app.protect_tenant_table('app.devices');
call app.protect_tenant_table('app.device_enrolment_codes');
call app.protect_tenant_table('app.staff_sessions');

-- A restaurant cannot un-suspend itself.
revoke update on app.restaurants from app_api, app_worker;
grant update (name, slug, logo_path, brand, prices_include_tax)
  on app.restaurants to app_api;

-- Global table: a tenant sees only the users who are on its own staff.
alter table app.users enable row level security;
create policy users_same_restaurant on app.users for select to app_api, app_worker
  using (exists (select 1 from app.staff_members s where s.user_id = users.id));
create policy users_platform on app.users for select to app_platform using (true);
grant select on app.users to app_api, app_worker, app_platform;

alter table app.permissions enable row level security;
create policy permissions_read on app.permissions for select using (true);
grant select on app.permissions to app_api, app_worker, app_platform;

insert into app.permissions (key, description) values
  ('dashboard.view',      'See the owner dashboard'),
  ('tables.operate',      'Open, transfer, merge and release tables'),
  ('tables.manage',       'Create and edit tables and QR codes'),
  ('menu.manage',         'Edit the menu, prices and taxes on items'),
  ('menu.availability',   'Mark items sold out or available'),
  ('orders.create',       'Create orders'),
  ('orders.approve',      'Accept or reject QR orders'),
  ('orders.cancel_new',   'Cancel items before the kitchen starts them'),
  ('orders.cancel_any',   'Cancel items already in preparation or served'),
  ('kitchen.update',      'Move kitchen tickets forward'),
  ('orders.serve',        'Mark food as served'),
  ('bills.create',        'Generate and print bills'),
  ('bills.discount',      'Apply discounts up to the limit of the role'),
  ('bills.void',          'Void an issued bill'),
  ('payments.record',     'Record payments'),
  ('payments.refund',     'Issue refunds and credit notes'),
  ('shifts.operate',      'Open and close own cash shift'),
  ('reports.view',        'See reports'),
  ('staff.manage',        'Manage staff and roles'),
  ('settings.manage',     'Change tax, payment, branch and device settings'),
  ('subscription.manage', 'Change the plan and pay for it');

create function app.seed_default_roles(p_restaurant uuid) returns void
language plpgsql as $$
begin
  insert into app.roles (restaurant_id, key, name, is_system, max_discount_bps) values
    (p_restaurant, 'owner',   'Owner',         true, 10000),
    (p_restaurant, 'manager', 'Manager',       true, 2000),
    (p_restaurant, 'cashier', 'Cashier',       true, 500),
    (p_restaurant, 'waiter',  'Waiter',        true, 0),
    (p_restaurant, 'kitchen', 'Kitchen staff', true, 0);

  insert into app.role_permissions (restaurant_id, role_id, permission_key)
  select p_restaurant, r.id, p.key
  from app.roles r join app.permissions p on case r.key
    when 'owner'   then true
    when 'manager' then p.key not in ('settings.manage','subscription.manage')
    when 'cashier' then p.key in ('tables.operate','orders.create','orders.approve',
      'orders.cancel_new','orders.serve','menu.availability','bills.create',
      'bills.discount','payments.record','shifts.operate')
    when 'waiter'  then p.key in ('tables.operate','orders.create','orders.approve',
      'orders.cancel_new','orders.serve')
    when 'kitchen' then p.key in ('kitchen.update','menu.availability')
    else false end
  where r.restaurant_id = p_restaurant and r.is_system;
end $$;
grant execute on function app.seed_default_roles(uuid) to app_api;

-- Lookups that must run BEFORE the tenant is known. These few SECURITY DEFINER
-- functions are the only doors through RLS: each takes a secret or a verified
-- identity and returns the minimum. Review any change to them twice.
create function app.resolve_staff_session(p_token_hash bytea)
returns table (session_id uuid, restaurant_id uuid, staff_id uuid, device_id uuid)
language sql stable security definer set search_path = '' as $$
  select s.id, s.restaurant_id, s.staff_id, s.device_id
  from app.staff_sessions s
  join app.staff_members m on m.id = s.staff_id and m.status = 'active'
  join app.restaurants r on r.id = s.restaurant_id and r.status = 'active'
  left join app.devices d on d.id = s.device_id
  where s.token_hash = p_token_hash and s.revoked_at is null
    and s.expires_at > now() and d.revoked_at is null
$$;

create function app.resolve_device(p_secret_hash bytea)
returns table (device_id uuid, restaurant_id uuid, branch_id uuid, kind app.device_kind)
language sql stable security definer set search_path = '' as $$
  select d.id, d.restaurant_id, d.branch_id, d.kind
  from app.devices d
  join app.restaurants r on r.id = d.restaurant_id and r.status = 'active'
  where d.secret_hash = p_secret_hash and d.revoked_at is null
$$;

create function app.memberships_for_user(p_user_id uuid)
returns table (restaurant_id uuid, restaurant_name text, staff_id uuid, role_key text)
language sql stable security definer set search_path = '' as $$
  select r.id, r.name, s.id, ro.key
  from app.staff_members s
  join app.restaurants r on r.id = s.restaurant_id and r.status = 'active'
  join app.roles ro on ro.id = s.role_id
  where s.user_id = p_user_id and s.status = 'active'
$$;

-- Call only with an identity that Supabase Auth has just verified: a confirmed email
-- is what entitles a person to the invitations sent to it.
create function app.sync_user(p_id uuid, p_email text, p_full_name text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into app.users (id, email, full_name)
  values (p_id, lower(p_email), p_full_name)
  on conflict (id) do update set email = excluded.email;

  update app.staff_members s set user_id = p_id, status = 'active'
  where s.status = 'invited' and s.invited_email = lower(p_email)
    and not exists (select 1 from app.staff_members x
                    where x.restaurant_id = s.restaurant_id and x.user_id = p_id);
end $$;

-- Marks the code used and tells the caller which restaurant it belongs to. The caller
-- creates the device in the same transaction, so a failure gives the code back.
create function app.claim_enrolment_code(p_code_hash bytea)
returns table (restaurant_id uuid, branch_id uuid, kind app.device_kind, name text)
language sql security definer set search_path = '' as $$
  update app.device_enrolment_codes c set used_at = now()
  from app.restaurants r
  where c.code_hash = p_code_hash and c.used_at is null and c.expires_at > now()
    and r.id = c.restaurant_id and r.status = 'active'
  returning c.restaurant_id, c.branch_id, c.kind, c.name
$$;
grant execute on function app.resolve_staff_session(bytea), app.resolve_device(bytea),
  app.memberships_for_user(uuid), app.sync_user(uuid, text, text),
  app.claim_enrolment_code(bytea) to app_api;
