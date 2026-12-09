-- 0008 · Kitchen tickets and printing.                          Ships in Phase 5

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

-- Set when the order is confirmed. Dishes ordered before this migration have no ticket.
alter table app.order_items
  add column ticket_id uuid,
  add foreign key (restaurant_id, ticket_id) references app.kitchen_tickets (restaurant_id, id);
create index order_items_ticket_idx on app.order_items (ticket_id);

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

call app.protect_tenant_table('app.kitchen_tickets');
call app.protect_tenant_table('app.printers');
call app.protect_tenant_table('app.print_jobs');
