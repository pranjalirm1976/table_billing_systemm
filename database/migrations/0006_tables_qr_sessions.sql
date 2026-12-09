-- 0006 · Tables, table sessions, QR codes and guests.        Ships in Phases 2 and 3

create type app.table_manual_status as enum ('none','reserved','cleaning','blocked');
create type app.table_session_status as enum ('open','billing','closed','merged','cancelled');

create table app.floor_areas (                    -- 'Ground floor', 'Terrace'
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  name          text not null,
  sort_order    int not null default 0,
  created_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (branch_id, name),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id)
);

create table app.dining_tables (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  area_id       uuid,
  label         text not null check (length(label) between 1 and 12),
  seats         int not null default 4 check (seats > 0),
  sort_order    int not null default 0,
  -- Only what cannot be derived. Occupied and billing come from the live session.
  manual_status app.table_manual_status not null default 'none',
  deleted_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id),
  foreign key (restaurant_id, area_id)   references app.floor_areas (restaurant_id, id)
);
create unique index dining_tables_label_key on app.dining_tables (branch_id, label)
  where deleted_at is null;

create table app.table_sessions (                 -- one party's visit
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  status        app.table_session_status not null default 'open',
  opened_via    text not null check (opened_via in ('qr','staff')),
  opened_by_staff_id uuid,
  guest_count   int check (guest_count > 0),
  business_date date not null,
  merged_into_id uuid,
  opened_at     timestamptz not null default now(),
  closed_at     timestamptz,
  closed_by_staff_id uuid,
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id),
  foreign key (restaurant_id, merged_into_id) references app.table_sessions (restaurant_id, id),
  foreign key (restaurant_id, opened_by_staff_id) references app.staff_members (restaurant_id, id),
  foreign key (restaurant_id, closed_by_staff_id) references app.staff_members (restaurant_id, id),
  check ((status = 'merged') = (merged_into_id is not null)),
  check ((status in ('open','billing')) = (closed_at is null))
);
create index table_sessions_live_idx on app.table_sessions (branch_id)
  where status in ('open','billing');
create index table_sessions_date_idx on app.table_sessions (branch_id, business_date);

-- Which tables a session occupies. Merge = several rows. Transfer = release one
-- row and add another.
create table app.table_session_tables (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  session_id    uuid not null,
  table_id      uuid not null,
  attached_at   timestamptz not null default now(),
  released_at   timestamptz,
  foreign key (restaurant_id, session_id) references app.table_sessions (restaurant_id, id),
  foreign key (restaurant_id, table_id)   references app.dining_tables (restaurant_id, id)
);
-- The rule the whole product rests on: a table has at most one live session.
create unique index one_live_session_per_table on app.table_session_tables (table_id)
  where released_at is null;
create index table_session_tables_session_idx on app.table_session_tables (session_id);

-- 128 random bits, stored readable because it is printed on the table and has to be
-- reprinted. It identifies a table. It does not authorise anything on its own.
create table app.qr_codes (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  table_id      uuid not null,
  token         text not null unique check (token ~ '^[A-Za-z0-9_-]{22,}$'),
  created_at    timestamptz not null default now(),
  revoked_at    timestamptz,
  unique (restaurant_id, id),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id),
  foreign key (restaurant_id, table_id)  references app.dining_tables (restaurant_id, id)
);
create unique index one_active_qr_per_table on app.qr_codes (table_id) where revoked_at is null;

-- One browser of one guest. It is tied to a visit, not only to the table, so the
-- next party at the table cannot see or extend this party's orders.
create table app.guest_sessions (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  qr_code_id    uuid not null,
  table_id      uuid not null,
  table_session_id uuid,                          -- null until the first order
  token_hash    bytea not null unique,
  display_name  text check (length(display_name) <= 40),
  expires_at    timestamptz not null,
  created_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  foreign key (restaurant_id, branch_id)  references app.branches (restaurant_id, id),
  foreign key (restaurant_id, qr_code_id) references app.qr_codes (restaurant_id, id),
  foreign key (restaurant_id, table_id)   references app.dining_tables (restaurant_id, id),
  foreign key (restaurant_id, table_session_id) references app.table_sessions (restaurant_id, id)
);
create index guest_sessions_visit_idx on app.guest_sessions (table_session_id);

create table app.service_requests (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  table_session_id uuid not null,
  guest_session_id uuid,
  kind          text not null check (kind in ('call_waiter','request_bill')),
  created_at    timestamptz not null default now(),
  resolved_at   timestamptz,
  resolved_by_staff_id uuid,
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id),
  foreign key (restaurant_id, table_session_id) references app.table_sessions (restaurant_id, id),
  foreign key (restaurant_id, guest_session_id) references app.guest_sessions (restaurant_id, id),
  foreign key (restaurant_id, resolved_by_staff_id) references app.staff_members (restaurant_id, id)
);
create unique index one_open_request_per_kind on app.service_requests (table_session_id, kind)
  where resolved_at is null;                      -- ten taps, one request

call app.protect_tenant_table('app.floor_areas', can_delete => true);
call app.protect_tenant_table('app.dining_tables');
call app.protect_tenant_table('app.table_sessions');
call app.protect_tenant_table('app.table_session_tables');
call app.protect_tenant_table('app.qr_codes');
call app.protect_tenant_table('app.guest_sessions');
call app.protect_tenant_table('app.service_requests');

-- security_invoker matters: without it a view runs as its owner and skips RLS.
create view app.v_table_status with (security_invoker = true) as
select t.id as table_id, t.restaurant_id, t.branch_id, t.area_id, t.label, t.seats, t.sort_order,
       s.id as session_id, s.opened_at, s.guest_count,
       case when s.status = 'billing' then 'billing'
            when s.status = 'open'    then 'occupied'
            when t.manual_status = 'none' then 'available'
            else t.manual_status::text end as status
from app.dining_tables t
left join app.table_session_tables st on st.table_id = t.id and st.released_at is null
left join app.table_sessions s on s.id = st.session_id
where t.deleted_at is null;
grant select on app.v_table_status to app_api, app_worker;

create function app.resolve_qr(p_token text)
returns table (qr_code_id uuid, restaurant_id uuid, branch_id uuid, table_id uuid)
language sql stable security definer set search_path = '' as $$
  select q.id, q.restaurant_id, q.branch_id, q.table_id
  from app.qr_codes q
  join app.dining_tables t on t.id = q.table_id and t.deleted_at is null
  join app.branches b on b.id = q.branch_id and b.is_active
  join app.restaurants r on r.id = q.restaurant_id and r.status = 'active'
  where q.token = p_token and q.revoked_at is null
$$;

create function app.resolve_guest(p_token_hash bytea)
returns table (guest_session_id uuid, restaurant_id uuid, branch_id uuid,
               table_id uuid, table_session_id uuid)
language sql stable security definer set search_path = '' as $$
  select g.id, g.restaurant_id, g.branch_id, g.table_id, g.table_session_id
  from app.guest_sessions g
  join app.qr_codes q on q.id = g.qr_code_id and q.revoked_at is null
  where g.token_hash = p_token_hash and g.expires_at > now()
$$;
grant execute on function app.resolve_qr(text), app.resolve_guest(bytea) to app_api;
