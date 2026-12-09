-- 0008 · Kitchen tickets and printing.                          Ships in Phase 5
--
--   kitchen_tickets   one per order and station (the KOT); its status is its slowest dish
--   printers          network printers on the restaurant's own network
--   print_jobs        what a print agent still has to print, and what happened to it

-- A small kitchen skips "started": one tap takes a ticket from new to ready.
alter table app.branches add column kitchen_one_tap boolean not null default false;

create table app.kitchen_tickets (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  order_id      uuid not null,
  station_id    uuid not null,
  ticket_no     int not null,                     -- counted per branch and business day
  business_date date not null,
  status        app.prep_status not null default 'new',
  created_at    timestamptz not null default now(),
  accepted_at   timestamptz,
  preparing_at  timestamptz,
  ready_at      timestamptz,
  served_at     timestamptz,
  -- The last change, so the kitchen can take back a mistaken tap for 60 seconds.
  undo          jsonb,
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (order_id, station_id),
  unique (branch_id, business_date, ticket_no),
  foreign key (restaurant_id, branch_id)  references app.branches (restaurant_id, id),
  foreign key (restaurant_id, order_id)   references app.orders (restaurant_id, id),
  foreign key (restaurant_id, station_id) references app.kitchen_stations (restaurant_id, id)
);
create index kitchen_tickets_live_idx on app.kitchen_tickets (branch_id, created_at)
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
  station_id    uuid,                             -- null: bills and receipts (Phase 6)
  name          text not null check (length(name) between 1 and 60),
  address       text not null check (address ~ '^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$'),
  paper_mm      int not null default 80 check (paper_mm in (58, 80)),
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  foreign key (restaurant_id, branch_id)  references app.branches (restaurant_id, id),
  foreign key (restaurant_id, station_id) references app.kitchen_stations (restaurant_id, id)
);
create unique index printers_name_key on app.printers (branch_id, name) where is_active;

create table app.print_jobs (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  printer_id    uuid not null,
  kind          text not null check (kind in ('kot','kot_cancel','bill','receipt','shift_report','test')),
  entity_id     uuid not null,
  copy_no       int not null default 1,           -- a reprint is a new copy and says DUPLICATE
  payload       jsonb not null,                   -- lines of text, never raw printer bytes
  status        text not null default 'queued' check (status in ('queued','sent','printed','failed')),
  attempts      int not null default 0,           -- times an agent took it
  sent_at       timestamptz,
  printed_at    timestamptz,
  last_error    text check (length(last_error) <= 200),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (printer_id, kind, entity_id, copy_no),  -- a retried request queues one job
  foreign key (restaurant_id, branch_id)  references app.branches (restaurant_id, id),
  foreign key (restaurant_id, printer_id) references app.printers (restaurant_id, id)
);
create index print_jobs_queue_idx on app.print_jobs (branch_id, created_at)
  where status in ('queued','sent','failed');

call app.protect_tenant_table('app.kitchen_tickets');
call app.protect_tenant_table('app.printers');
call app.protect_tenant_table('app.print_jobs');
