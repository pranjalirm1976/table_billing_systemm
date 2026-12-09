-- 0005 · Taxes, kitchen stations and the menu.                   Ships in Phase 2
-- Money is bigint paise. Rates are basis points (250 = 2.5%). No floats anywhere.

create type app.tax_component as enum ('cgst','sgst','utgst','igst','cess','vat');
create type app.food_type     as enum ('veg','non_veg','egg');

create table app.tax_groups (                     -- 'Restaurant service', 'Liquor (VAT)'
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references app.restaurants(id),
  name          text not null,
  hsn_sac       text,
  is_default    boolean not null default false,
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (restaurant_id, name)
);
create unique index tax_groups_one_default on app.tax_groups (restaurant_id) where is_default;

-- A rate change is a new dated row, so old bills stay explainable and a change
-- can be entered ahead of its start date. GST is always stored as cgst + sgst: whether
-- the second half is called UTGST depends on the branch's state and is decided on the bill.
create table app.tax_rates (
  id             uuid primary key default gen_random_uuid(),
  restaurant_id  uuid not null,
  tax_group_id   uuid not null,
  component      app.tax_component not null,
  rate_bps       int not null check (rate_bps between 0 and 10000),
  effective_from date not null,
  effective_to   date,                            -- exclusive; null = open ended
  created_at     timestamptz not null default now(),
  foreign key (restaurant_id, tax_group_id) references app.tax_groups (restaurant_id, id),
  check (effective_to is null or effective_to > effective_from),
  exclude using gist (tax_group_id with =, component with =,
    daterange(effective_from, effective_to) with &&)
);

create table app.kitchen_stations (               -- 'Tandoor', 'Chinese', 'Bar'
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  name          text not null,
  is_default    boolean not null default false,
  late_after_minutes int not null default 15 check (late_after_minutes > 0),
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id)
);
create unique index kitchen_stations_name_key on app.kitchen_stations (branch_id, name)
  where is_active;
create unique index kitchen_stations_one_default on app.kitchen_stations (branch_id)
  where is_default;

create table app.menu_categories (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references app.restaurants(id),
  name          text not null,
  translations  jsonb not null default '{}',      -- {"hi": {"name": "..."}}
  tax_group_id  uuid,                             -- null = restaurant default
  serve_from    time,
  serve_until   time,
  sort_order    int not null default 0,
  is_active     boolean not null default true,
  deleted_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  check ((serve_from is null) = (serve_until is null)),
  foreign key (restaurant_id, tax_group_id) references app.tax_groups (restaurant_id, id)
);
create unique index menu_categories_name_key on app.menu_categories (restaurant_id, lower(name))
  where deleted_at is null;

create table app.menu_items (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  category_id   uuid not null,
  name          text not null check (length(name) between 1 and 120),
  description   text check (length(description) <= 600),
  translations  jsonb not null default '{}',
  food_type     app.food_type not null,
  image_path    text,
  short_code    text,                             -- fast entry at the till: '104'
  tax_group_id  uuid,                             -- null = inherit from category
  allow_instructions boolean not null default true,
  sort_order    int not null default 0,
  version       int not null default 1,           -- two people editing: the second is told
  is_active     boolean not null default true,
  deleted_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  foreign key (restaurant_id, category_id)  references app.menu_categories (restaurant_id, id),
  foreign key (restaurant_id, tax_group_id) references app.tax_groups (restaurant_id, id)
);
create unique index menu_items_short_code_key on app.menu_items (restaurant_id, short_code)
  where short_code is not null and deleted_at is null;
create index menu_items_category_idx on app.menu_items (category_id, sort_order)
  where deleted_at is null;

-- Prices live only here. An item without variants has one row named 'Regular'.
create table app.item_variants (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  menu_item_id  uuid not null,
  name          text not null default 'Regular',
  price_paise   bigint not null check (price_paise >= 0),
  is_default    boolean not null default false,
  sort_order    int not null default 0,
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (restaurant_id, menu_item_id, id),       -- lets order_items prove variant is of item
  foreign key (restaurant_id, menu_item_id) references app.menu_items (restaurant_id, id)
);
create unique index item_variants_one_default on app.item_variants (menu_item_id)
  where is_default and is_active;
-- Removed variants stay, because old orders point to them, and free their name.
create unique index item_variants_name_key on app.item_variants (menu_item_id, name)
  where is_active;

create table app.modifier_groups (                -- 'Choose spice level', 'Extra toppings'
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references app.restaurants(id),
  name          text not null,
  min_select    int not null default 0 check (min_select >= 0),
  max_select    int not null default 1,
  version       int not null default 1,
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  check (max_select >= 1 and max_select >= min_select)
);

create table app.modifier_options (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  group_id      uuid not null,
  name          text not null,
  price_paise   bigint not null default 0 check (price_paise >= 0),
  sort_order    int not null default 0,
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  foreign key (restaurant_id, group_id) references app.modifier_groups (restaurant_id, id)
);
create unique index modifier_options_name_key on app.modifier_options (group_id, name)
  where is_active;

create table app.menu_item_modifier_groups (
  restaurant_id uuid not null,
  menu_item_id  uuid not null,
  group_id      uuid not null,
  sort_order    int not null default 0,
  primary key (menu_item_id, group_id),
  foreign key (restaurant_id, menu_item_id) references app.menu_items (restaurant_id, id),
  foreign key (restaurant_id, group_id)     references app.modifier_groups (restaurant_id, id)
);

-- What differs per branch. No row = available, default station.
create table app.branch_menu_items (
  restaurant_id uuid not null,
  branch_id     uuid not null,
  menu_item_id  uuid not null,
  is_available  boolean not null default true,
  unavailable_until timestamptz,                  -- 'sold out for today'
  station_id    uuid,
  updated_at    timestamptz not null default now(),
  primary key (branch_id, menu_item_id),
  foreign key (restaurant_id, branch_id)    references app.branches (restaurant_id, id),
  foreign key (restaurant_id, menu_item_id) references app.menu_items (restaurant_id, id),
  foreign key (restaurant_id, station_id)   references app.kitchen_stations (restaurant_id, id)
);

call app.protect_tenant_table('app.tax_groups');
call app.protect_tenant_table('app.tax_rates', can_delete => true);
-- A planned rate may be withdrawn, and so may a typing mistake on the day it was made.
-- Anything older stays. Bills copy their rates, so this never changes a bill.
create policy only_recent_rates on app.tax_rates as restrictive for delete to app_api, app_worker
  using (effective_from > (now() at time zone 'Asia/Kolkata')::date
         or created_at > now() - interval '24 hours');
call app.protect_tenant_table('app.kitchen_stations');
call app.protect_tenant_table('app.menu_categories');
call app.protect_tenant_table('app.menu_items');
call app.protect_tenant_table('app.item_variants');
call app.protect_tenant_table('app.modifier_groups');
call app.protect_tenant_table('app.modifier_options');
call app.protect_tenant_table('app.menu_item_modifier_groups', can_delete => true);
call app.protect_tenant_table('app.branch_menu_items');

-- Every branch has a place where dishes are cooked. New branches get one in the API.
insert into app.kitchen_stations (restaurant_id, branch_id, name, is_default)
select restaurant_id, id, 'Kitchen', true from app.branches;
