-- 0009 · Feedback and report summaries.                          Ships in Phase 7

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

-- Rebuilt for a whole day from bills, payments and orders. Never edited in place,
-- so running the job again is always safe.
create table app.daily_branch_summary (
  restaurant_id uuid not null,
  branch_id     uuid not null,
  business_date date not null,
  bills_count   int not null,
  orders_count  int not null,
  qr_orders_count int not null,
  gross_paise   bigint not null,
  discount_paise bigint not null,
  taxable_paise bigint not null,
  tax_paise     bigint not null,
  total_paise   bigint not null,
  credit_notes_paise bigint not null,
  by_method     jsonb not null,
  by_hour       jsonb not null,
  built_at      timestamptz not null default now(),
  primary key (branch_id, business_date),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id)
);

create table app.daily_item_summary (
  restaurant_id uuid not null,
  branch_id     uuid not null,
  business_date date not null,
  menu_item_id  uuid not null,
  quantity_sold int not null,
  quantity_cancelled int not null,
  sales_paise   bigint not null,
  primary key (branch_id, business_date, menu_item_id),
  foreign key (restaurant_id, branch_id)    references app.branches (restaurant_id, id),
  foreign key (restaurant_id, menu_item_id) references app.menu_items (restaurant_id, id)
);

call app.protect_tenant_table('app.feedback', can_update => false);
call app.protect_tenant_table('app.daily_branch_summary');
call app.protect_tenant_table('app.daily_item_summary', can_delete => true);
revoke insert, update on app.daily_branch_summary, app.daily_item_summary from app_api;
revoke delete on app.daily_item_summary from app_api;
