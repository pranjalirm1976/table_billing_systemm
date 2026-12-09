-- 0007 · Orders, and what QR ordering needs.                    Ships in Phases 3 and 4
-- Two separate questions, two separate fields:
--   orders.status            is this order commercially valid?
--   order_items.prep_status  how far is the kitchen with this dish?

create type app.order_source as enum ('qr','waiter');
create type app.order_type   as enum ('dine_in','takeaway','delivery');
create type app.order_status as enum ('pending_approval','confirmed','rejected','cancelled');
create type app.prep_status  as enum ('new','accepted','preparing','ready','served','cancelled');

create table app.orders (
  id            uuid primary key default gen_random_uuid(), -- made by the device if offline
  restaurant_id uuid not null,
  branch_id     uuid not null,
  table_session_id uuid,
  order_type    app.order_type not null default 'dine_in',
  source        app.order_source not null,
  status        app.order_status not null,
  order_no      int not null,                     -- restarts each business day
  business_date date not null,
  client_request_id uuid not null,                -- same cart, same key, one order
  cart_hash     bytea not null,                   -- spots "looks like a repeat"
  guest_session_id uuid,
  created_by_staff_id uuid,
  device_id     uuid,
  notes         text check (length(notes) <= 300),
  decided_by_staff_id uuid,                       -- accepted or rejected by
  decided_at    timestamptz,
  status_reason text,                             -- why rejected or cancelled
  placed_at     timestamptz not null default now(), -- device time if made offline
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (restaurant_id, client_request_id),
  unique (branch_id, business_date, order_no),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id),
  foreign key (restaurant_id, table_session_id) references app.table_sessions (restaurant_id, id),
  foreign key (restaurant_id, guest_session_id) references app.guest_sessions (restaurant_id, id),
  foreign key (restaurant_id, created_by_staff_id) references app.staff_members (restaurant_id, id),
  foreign key (restaurant_id, decided_by_staff_id) references app.staff_members (restaurant_id, id),
  foreign key (restaurant_id, device_id) references app.devices (restaurant_id, id),
  check (order_type <> 'dine_in' or table_session_id is not null),
  check ((source = 'qr') = (guest_session_id is not null)),
  check ((source = 'waiter') = (created_by_staff_id is not null)),
  check (status not in ('rejected','cancelled') or status_reason is not null)
);
create index orders_session_idx on app.orders (table_session_id, placed_at);
create index orders_pending_idx on app.orders (branch_id, placed_at)
  where status = 'pending_approval';
create index orders_guest_recent_idx on app.orders (guest_session_id, created_at desc)
  where guest_session_id is not null;

create table app.order_items (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  order_id      uuid not null,
  menu_item_id  uuid not null,
  variant_id    uuid not null,
  line_no       int not null,                     -- as the guest wrote it
  -- Copied at order time: editing the menu never changes an existing order.
  item_name     text not null,
  variant_name  text not null,
  food_type     app.food_type not null,
  unit_price_paise bigint not null check (unit_price_paise >= 0),     -- variant only
  modifiers_paise  bigint not null default 0 check (modifiers_paise >= 0), -- per unit
  price_includes_tax boolean not null,
  tax_group_id  uuid,                             -- null: no tax was set up
  quantity      int not null check (quantity between 1 and 99),
  cancelled_quantity int not null default 0,
  instructions  text check (length(instructions) <= 200),
  prep_status   app.prep_status not null default 'new',
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  foreign key (restaurant_id, order_id)  references app.orders (restaurant_id, id),
  foreign key (restaurant_id, menu_item_id, variant_id)
    references app.item_variants (restaurant_id, menu_item_id, id),
  foreign key (restaurant_id, tax_group_id) references app.tax_groups (restaurant_id, id),
  check (cancelled_quantity between 0 and quantity),
  check ((prep_status = 'cancelled') = (cancelled_quantity = quantity))
);
create index order_items_order_idx  on app.order_items (order_id);
create index order_items_menu_idx   on app.order_items (restaurant_id, menu_item_id, created_at);

create table app.order_item_modifiers (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  order_item_id uuid not null,
  option_id     uuid not null,
  group_name    text not null,
  option_name   text not null,
  price_paise   bigint not null check (price_paise >= 0),
  foreign key (restaurant_id, order_item_id) references app.order_items (restaurant_id, id),
  foreign key (restaurant_id, option_id)     references app.modifier_options (restaurant_id, id)
);
create index order_item_modifiers_item_idx on app.order_item_modifiers (order_item_id);

-- Every removal leaves a trace: cancelling after cooking is a classic leak.
create table app.order_item_cancellations (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  order_item_id uuid not null,
  quantity      int not null check (quantity > 0),
  prep_status_at_cancel app.prep_status not null,
  reason        text not null,
  cancelled_by_staff_id uuid not null,
  approved_by_staff_id  uuid,
  created_at    timestamptz not null default now(),
  foreign key (restaurant_id, order_item_id) references app.order_items (restaurant_id, id),
  foreign key (restaurant_id, cancelled_by_staff_id) references app.staff_members (restaurant_id, id),
  foreign key (restaurant_id, approved_by_staff_id)  references app.staff_members (restaurant_id, id)
);
create index order_item_cancellations_item_idx on app.order_item_cancellations (order_item_id);

call app.protect_tenant_table('app.orders');
call app.protect_tenant_table('app.order_items');
call app.protect_tenant_table('app.order_item_modifiers', can_update => false);
call app.protect_tenant_table('app.order_item_cancellations', can_update => false);

-- The running bill is computed, never stored, so it cannot drift from the orders.
create view app.v_session_running_total with (security_invoker = true) as
select o.restaurant_id, o.branch_id, o.table_session_id,
       count(distinct o.id) as orders_count,
       sum((i.quantity - i.cancelled_quantity)
           * (i.unit_price_paise + i.modifiers_paise))::bigint as items_total_paise
from app.orders o join app.order_items i on i.order_id = o.id
where o.status = 'confirmed' and o.table_session_id is not null
group by o.restaurant_id, o.branch_id, o.table_session_id;
grant select on app.v_session_running_total to app_api, app_worker;

-- ── QR codes ────────────────────────────────────────────────────────────────
-- Every table has an active code from the start. Tables made before this migration get
-- theirs here: 128 bits out of two random UUIDs. New tables get one from the API.
insert into app.qr_codes (restaurant_id, branch_id, table_id, token)
select t.restaurant_id, t.branch_id, t.id,
       rtrim(translate(encode(substring(
         sha256((gen_random_uuid()::text || gen_random_uuid()::text)::bytea) for 16),
         'base64'), '+/', '-_'), '=')
from app.dining_tables t
where t.deleted_at is null
  and not exists (select 1 from app.qr_codes q where q.table_id = t.id and q.revoked_at is null);

-- A guest may call the waiter before ordering, when the table has no visit yet. So a
-- request belongs to the table, and to the visit only if there is one.
alter table app.service_requests alter column table_session_id drop not null;
alter table app.service_requests add column table_id uuid;
update app.service_requests r set table_id = (
  select t.table_id from app.table_session_tables t
  where t.session_id = r.table_session_id order by t.attached_at limit 1);
alter table app.service_requests
  alter column table_id set not null,
  add foreign key (restaurant_id, table_id) references app.dining_tables (restaurant_id, id);
drop index app.one_open_request_per_kind;
create unique index one_open_request_per_kind on app.service_requests (table_id, kind)
  where resolved_at is null;                      -- ten taps, one request

-- As before, and now it also ends with the table, the branch or the restaurant.
create or replace function app.resolve_guest(p_token_hash bytea)
returns table (guest_session_id uuid, restaurant_id uuid, branch_id uuid,
               table_id uuid, table_session_id uuid)
language sql stable security definer set search_path = '' as $$
  select g.id, g.restaurant_id, g.branch_id, g.table_id, g.table_session_id
  from app.guest_sessions g
  join app.qr_codes q on q.id = g.qr_code_id and q.revoked_at is null
  join app.dining_tables t on t.id = g.table_id and t.deleted_at is null
  join app.branches b on b.id = g.branch_id and b.is_active
  join app.restaurants r on r.id = g.restaurant_id and r.status = 'active'
  where g.token_hash = p_token_hash and g.expires_at > now()
$$;

-- Phones that only looked at the menu are forgotten after 30 days.
create index guest_sessions_cleanup_idx on app.guest_sessions (expires_at)
  where table_session_id is null;
create function app.delete_old_guests(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path = '' as $$
declare v_count int;
begin
  delete from app.guest_sessions g
  where g.table_session_id is null and g.expires_at < p_now - interval '30 days'
    and not exists (select 1 from app.orders o where o.guest_session_id = g.id)
    and not exists (select 1 from app.service_requests s where s.guest_session_id = g.id);
  get diagnostics v_count = row_count;
  return v_count;
end $$;
grant execute on function app.delete_old_guests(timestamptz) to app_worker;
create index service_requests_guest_idx on app.service_requests (guest_session_id);
