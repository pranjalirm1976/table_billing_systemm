-- 0007 · Orders, kitchen tickets and printing.            Ships in Phases 3, 4 and 5
-- Two separate questions, two separate fields:
--   orders.status            is this order commercially valid?
--   order_items.prep_status  how far is the kitchen with this dish?

create type app.order_source as enum ('qr','waiter');
create type app.order_type   as enum ('dine_in','takeaway','delivery');
create type app.order_status as enum ('pending_approval','confirmed','rejected','cancelled');
create type app.prep_status  as enum ('new','accepted','preparing','ready','served','cancelled');

create table app.orders (
  id            uuid primary key,                 -- UUIDv7 made by the client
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

create table app.kitchen_tickets (                -- one per order per station (KOT)
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  order_id      uuid not null,
  station_id    uuid not null,
  ticket_no     int not null,
  business_date date not null,
  status        app.prep_status not null default 'new',  -- slowest live item
  created_at    timestamptz not null default now(),
  accepted_at   timestamptz,
  preparing_at  timestamptz,
  ready_at      timestamptz,
  served_at     timestamptz,
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (order_id, station_id),
  unique (branch_id, business_date, ticket_no),
  foreign key (restaurant_id, branch_id)  references app.branches (restaurant_id, id),
  foreign key (restaurant_id, order_id)   references app.orders (restaurant_id, id),
  foreign key (restaurant_id, station_id) references app.kitchen_stations (restaurant_id, id)
);
create index kitchen_tickets_live_idx on app.kitchen_tickets (station_id, created_at)
  where status in ('new','accepted','preparing','ready');

create table app.order_items (
  id            uuid primary key,
  restaurant_id uuid not null,
  order_id      uuid not null,
  menu_item_id  uuid not null,
  variant_id    uuid not null,
  -- Copied at order time: editing the menu never changes an existing order.
  item_name     text not null,
  variant_name  text not null,
  food_type     app.food_type not null,
  unit_price_paise bigint not null check (unit_price_paise >= 0),     -- variant only
  modifiers_paise  bigint not null default 0 check (modifiers_paise >= 0), -- per unit
  price_includes_tax boolean not null,
  tax_group_id  uuid not null,
  quantity      int not null check (quantity between 1 and 99),
  cancelled_quantity int not null default 0,
  instructions  text check (length(instructions) <= 200),
  prep_status   app.prep_status not null default 'new',
  ticket_id     uuid,                             -- set when the order is confirmed
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  foreign key (restaurant_id, order_id)  references app.orders (restaurant_id, id),
  foreign key (restaurant_id, menu_item_id, variant_id)
    references app.item_variants (restaurant_id, menu_item_id, id),
  foreign key (restaurant_id, tax_group_id) references app.tax_groups (restaurant_id, id),
  foreign key (restaurant_id, ticket_id)    references app.kitchen_tickets (restaurant_id, id),
  check (cancelled_quantity between 0 and quantity),
  check ((prep_status = 'cancelled') = (cancelled_quantity = quantity))
);
create index order_items_order_idx  on app.order_items (order_id);
create index order_items_ticket_idx on app.order_items (ticket_id);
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

create table app.printers (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  agent_device_id uuid,
  station_id    uuid,                             -- null = receipt printer
  name          text not null,
  address       text not null,                    -- '192.168.1.50:9100' or 'usb:...'
  paper_mm      int not null default 80 check (paper_mm in (58, 80)),
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  foreign key (restaurant_id, branch_id)  references app.branches (restaurant_id, id),
  foreign key (restaurant_id, station_id) references app.kitchen_stations (restaurant_id, id),
  foreign key (restaurant_id, agent_device_id) references app.devices (restaurant_id, id)
);

create table app.print_jobs (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  printer_id    uuid not null,
  kind          text not null check (kind in ('kot','kot_cancel','bill','receipt','shift_report')),
  entity_id     uuid not null,
  copy_no       int not null default 1,           -- above 1 prints 'DUPLICATE'
  payload       jsonb not null,
  status        text not null default 'queued' check (status in ('queued','sent','printed','failed')),
  attempts      int not null default 0,
  last_error    text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (printer_id, kind, entity_id, copy_no),  -- a retried request queues one job
  foreign key (restaurant_id, branch_id)  references app.branches (restaurant_id, id),
  foreign key (restaurant_id, printer_id) references app.printers (restaurant_id, id)
);
create index print_jobs_queue_idx on app.print_jobs (printer_id, created_at)
  where status in ('queued','sent');

call app.protect_tenant_table('app.orders');
call app.protect_tenant_table('app.kitchen_tickets');
call app.protect_tenant_table('app.order_items');
call app.protect_tenant_table('app.order_item_modifiers', can_update => false);
call app.protect_tenant_table('app.order_item_cancellations', can_update => false);
call app.protect_tenant_table('app.printers');
call app.protect_tenant_table('app.print_jobs');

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
