-- 0009 · Bills, GST documents, payments, refunds, cash shifts.   Ships in Phase 6
--
--   bills, bill_items, bill_taxes, bill_discounts   the GST document and what is on it
--   invoice_series     gapless numbers per till and financial year (CGST Rule 46)
--   payments           money received, and who or what confirmed it
--   credit_notes, refunds, cash_shifts, cash_movements, payment_accounts, webhooks
--
-- Totals are calculated by one function in packages/domain (tax.ts) and stored here.
-- The checks below make sure the stored parts add up and that money cannot appear or vanish.

create type app.document_type  as enum ('tax_invoice','bill_of_supply','receipt','credit_note');
create type app.bill_status    as enum ('draft','issued','void');
create type app.payment_method as enum ('cash','upi','card','other');
create type app.payment_status as enum ('initiated','pending','succeeded','failed','cancelled');
create type app.payment_verification as enum ('none','staff','gateway');

create table app.customers (                      -- optional; never needed to order
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references app.restaurants(id),
  phone         text check (phone ~ '^\+[1-9][0-9]{7,14}$'),
  name          text,
  marketing_consent_at timestamptz,               -- null = no marketing messages
  erased_at     timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (restaurant_id, phone)
);

create table app.discounts (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references app.restaurants(id),
  name          text not null,
  kind          text not null check (kind in ('percent','fixed')),
  value         bigint not null check (value > 0), -- basis points or paise
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  check (kind <> 'percent' or value <= 10000)
);

-- GST numbers: consecutive, at most 16 characters, unique per GSTIN per financial
-- year, several series allowed (CGST Rule 46). One series per terminal means a
-- terminal can keep numbering while offline. 'A1/2627/000042' is 14 characters.
create table app.invoice_series (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  tax_registration_id uuid not null,
  branch_id     uuid not null,
  device_id     uuid,
  doc_type      app.document_type not null,
  prefix        text not null check (prefix ~ '^[A-Z0-9]{1,4}$'),
  financial_year char(4) not null check (financial_year ~ '^[0-9]{4}$'),  -- '2627'
  next_number   int not null default 1 check (next_number between 1 and 1000000),
  created_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (tax_registration_id, financial_year, prefix),
  unique nulls not distinct (branch_id, device_id, doc_type, financial_year),
  foreign key (restaurant_id, tax_registration_id)
    references app.tax_registrations (restaurant_id, id),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id),
  foreign key (restaurant_id, device_id) references app.devices (restaurant_id, id)
);

-- The row lock makes numbers gapless: a rollback gives the number back.
create function app.take_document_number(p_series uuid)
returns table (doc_seq int, doc_number text) language plpgsql as $$
begin
  return query
    update app.invoice_series s set next_number = s.next_number + 1
    where s.id = p_series
    returning s.next_number - 1,
      s.prefix || '/' || s.financial_year || '/' || lpad((s.next_number - 1)::text, 6, '0');
  if not found then raise exception 'SERIES_NOT_FOUND'; end if;
end $$;

create table app.bills (
  id            uuid primary key,
  restaurant_id uuid not null,
  branch_id     uuid not null,
  table_session_id uuid,
  status        app.bill_status not null default 'draft',
  doc_type      app.document_type not null check (doc_type <> 'credit_note'),
  series_id     uuid,
  doc_seq       int,
  doc_number    text check (length(doc_number) <= 16),
  business_date date not null,
  issued_at     timestamptz,
  issued_by_staff_id uuid,
  customer_id   uuid,
  buyer_name    text,
  buyer_gstin   text check (buyer_gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]{3}$'),
  seller_snapshot jsonb,                          -- name, address, GSTIN, FSSAI as printed
  items_paise     bigint not null default 0 check (items_paise >= 0),
  discount_paise  bigint not null default 0 check (discount_paise >= 0),
  taxable_paise   bigint not null default 0 check (taxable_paise >= 0),
  tax_paise       bigint not null default 0 check (tax_paise >= 0),
  round_off_paise int    not null default 0 check (round_off_paise between -50 and 50),
  total_paise     bigint not null default 0 check (total_paise >= 0),
  replaces_bill_id uuid,                          -- void and re-issue chain
  void_reason   text,
  voided_at     timestamptz,
  voided_by_staff_id uuid,
  public_token  text unique,                      -- link to the digital receipt
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (series_id, doc_seq),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id),
  foreign key (restaurant_id, table_session_id) references app.table_sessions (restaurant_id, id),
  foreign key (restaurant_id, series_id) references app.invoice_series (restaurant_id, id),
  foreign key (restaurant_id, customer_id) references app.customers (restaurant_id, id),
  foreign key (restaurant_id, replaces_bill_id) references app.bills (restaurant_id, id),
  foreign key (restaurant_id, issued_by_staff_id) references app.staff_members (restaurant_id, id),
  foreign key (restaurant_id, voided_by_staff_id) references app.staff_members (restaurant_id, id),
  check (total_paise = taxable_paise + tax_paise + round_off_paise),
  check ((status = 'draft') = (doc_number is null)),
  check (status = 'draft' or (series_id is not null and doc_seq is not null
         and issued_at is not null and seller_snapshot is not null)),
  check ((status = 'void') = (voided_at is not null)),
  check (status <> 'void' or (void_reason is not null and voided_by_staff_id is not null)),
  check (doc_type = 'tax_invoice' or tax_paise = 0)  -- only a tax invoice may show tax
);
create index bills_session_idx on app.bills (table_session_id);
create index bills_date_idx    on app.bills (branch_id, business_date) where status = 'issued';

create table app.bill_items (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  bill_id       uuid not null,
  order_item_id uuid not null,
  description   text not null,
  hsn_sac       text,
  quantity      int not null check (quantity > 0),
  unit_price_paise bigint not null check (unit_price_paise >= 0),
  gross_paise   bigint not null check (gross_paise >= 0),
  discount_paise bigint not null default 0,
  taxable_paise bigint not null check (taxable_paise >= 0),
  tax_group_id  uuid,                             -- null: no tax, as on the order
  unique (restaurant_id, id),
  unique (bill_id, order_item_id),
  foreign key (restaurant_id, bill_id)       references app.bills (restaurant_id, id),
  foreign key (restaurant_id, order_item_id) references app.order_items (restaurant_id, id),
  foreign key (restaurant_id, tax_group_id)  references app.tax_groups (restaurant_id, id),
  check (gross_paise = quantity * unit_price_paise),
  check (discount_paise between 0 and gross_paise)
);
create index bill_items_order_item_idx on app.bill_items (order_item_id);

create table app.bill_taxes (                     -- rates copied, not looked up later
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  bill_id       uuid not null,
  tax_group_id  uuid not null,
  component     app.tax_component not null,
  rate_bps      int not null check (rate_bps between 0 and 10000),
  taxable_paise bigint not null check (taxable_paise >= 0),
  amount_paise  bigint not null check (amount_paise >= 0),
  unique (bill_id, tax_group_id, component),
  foreign key (restaurant_id, bill_id)      references app.bills (restaurant_id, id),
  foreign key (restaurant_id, tax_group_id) references app.tax_groups (restaurant_id, id)
);

create table app.bill_discounts (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  bill_id       uuid not null,
  discount_id   uuid,                             -- null = typed in by hand
  kind          text not null check (kind in ('percent','fixed')),
  value         bigint not null check (value > 0),
  amount_paise  bigint not null check (amount_paise >= 0),
  reason        text not null,
  applied_by_staff_id  uuid not null,
  approved_by_staff_id uuid,                      -- needed above the role's limit
  created_at    timestamptz not null default now(),
  foreign key (restaurant_id, bill_id)     references app.bills (restaurant_id, id),
  foreign key (restaurant_id, discount_id) references app.discounts (restaurant_id, id),
  foreign key (restaurant_id, applied_by_staff_id)  references app.staff_members (restaurant_id, id),
  foreign key (restaurant_id, approved_by_staff_id) references app.staff_members (restaurant_id, id)
);
create index bill_discounts_bill_idx on app.bill_discounts (bill_id);

create table app.cash_shifts (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  branch_id     uuid not null,
  device_id     uuid not null,
  opened_by_staff_id uuid not null,
  opening_float_paise bigint not null check (opening_float_paise >= 0),
  opened_at     timestamptz not null default now(),
  closed_by_staff_id uuid,
  expected_cash_paise bigint,
  counted_cash_paise  bigint check (counted_cash_paise >= 0),
  closing_note  text,
  closed_at     timestamptz,
  unique (restaurant_id, id),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id),
  foreign key (restaurant_id, device_id) references app.devices (restaurant_id, id),
  foreign key (restaurant_id, opened_by_staff_id) references app.staff_members (restaurant_id, id),
  foreign key (restaurant_id, closed_by_staff_id) references app.staff_members (restaurant_id, id),
  check ((closed_at is null) = (counted_cash_paise is null))
);
create unique index one_open_shift_per_device on app.cash_shifts (device_id) where closed_at is null;

create table app.cash_movements (                 -- petty cash in and out of the drawer
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  shift_id      uuid not null,
  amount_paise  bigint not null check (amount_paise <> 0),
  reason        text not null,
  staff_id      uuid not null,
  created_at    timestamptz not null default now(),
  foreign key (restaurant_id, shift_id) references app.cash_shifts (restaurant_id, id),
  foreign key (restaurant_id, staff_id) references app.staff_members (restaurant_id, id)
);
create index cash_movements_shift_idx on app.cash_movements (shift_id);

-- Each restaurant connects its OWN gateway account: we never hold its money.
create table app.payment_accounts (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references app.restaurants(id),
  provider      text not null,
  key_id        text not null,
  secret_ciphertext bytea not null,               -- encrypted with a key outside the DB
  webhook_secret_ciphertext bytea not null,
  webhook_path_token text not null unique,
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id)
);
create unique index one_active_account on app.payment_accounts (restaurant_id, provider)
  where is_active;

create table app.payments (
  id            uuid primary key,
  restaurant_id uuid not null,
  branch_id     uuid not null,
  bill_id       uuid not null,
  method        app.payment_method not null,
  status        app.payment_status not null,
  verification  app.payment_verification not null default 'none',
  amount_paise  bigint not null check (amount_paise > 0),
  tip_paise     bigint not null default 0 check (tip_paise >= 0),
  cash_tendered_paise bigint,
  reference     text,                             -- UPI ref or card slip number
  payment_account_id  uuid,
  provider_order_id   text,                       -- id of the gateway QR or order
  provider_payment_id text,
  failure_reason text,
  is_excess     boolean not null default false,   -- money arrived after full payment
  shift_id      uuid,
  recorded_by_staff_id uuid,
  idempotency_key uuid not null,
  business_date date not null,
  created_at    timestamptz not null default now(),
  succeeded_at  timestamptz,
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (restaurant_id, idempotency_key),
  unique (payment_account_id, provider_payment_id), -- one gateway payment counts once
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id),
  foreign key (restaurant_id, bill_id)   references app.bills (restaurant_id, id),
  foreign key (restaurant_id, shift_id)  references app.cash_shifts (restaurant_id, id),
  foreign key (restaurant_id, payment_account_id) references app.payment_accounts (restaurant_id, id),
  foreign key (restaurant_id, recorded_by_staff_id) references app.staff_members (restaurant_id, id),
  -- "The customer tapped Pay" can never be stored as money received.
  check (status <> 'succeeded' or (verification <> 'none' and succeeded_at is not null)),
  check (verification <> 'gateway' or (payment_account_id is not null
         and provider_payment_id is not null)),
  check (verification <> 'staff' or recorded_by_staff_id is not null),
  check (method <> 'cash' or (shift_id is not null and cash_tendered_paise is not null
         and cash_tendered_paise >= amount_paise + tip_paise))
);
create index payments_bill_idx on app.payments (bill_id);
create index payments_date_idx on app.payments (branch_id, business_date) where status = 'succeeded';
create index payments_provider_order_idx on app.payments (payment_account_id, provider_order_id)
  where provider_order_id is not null;

create table app.payment_webhook_events (         -- stored raw first, processed after
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  payment_account_id uuid not null,
  provider_event_id text not null,
  event_type    text not null,
  payload       jsonb not null,
  received_at   timestamptz not null default now(),
  processed_at  timestamptz,
  error         text,
  unique (payment_account_id, provider_event_id),
  foreign key (restaurant_id, payment_account_id)
    references app.payment_accounts (restaurant_id, id)
);

create table app.credit_notes (                   -- corrects an issued bill for GST
  id            uuid primary key,
  restaurant_id uuid not null,
  branch_id     uuid not null,
  bill_id       uuid not null,
  series_id     uuid not null,
  doc_seq       int not null,
  doc_number    text not null check (length(doc_number) <= 16),
  reason        text not null,
  taxable_paise bigint not null check (taxable_paise >= 0),
  tax_paise     bigint not null check (tax_paise >= 0),
  round_off_paise int not null default 0 check (round_off_paise between -50 and 50),
  total_paise   bigint not null check (total_paise > 0),
  taxes         jsonb not null,                   -- per component, as printed
  business_date date not null,
  issued_by_staff_id uuid not null,
  issued_at     timestamptz not null default now(),
  unique (restaurant_id, id),
  unique (series_id, doc_seq),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id),
  foreign key (restaurant_id, bill_id)   references app.bills (restaurant_id, id),
  foreign key (restaurant_id, series_id) references app.invoice_series (restaurant_id, id),
  foreign key (restaurant_id, issued_by_staff_id) references app.staff_members (restaurant_id, id),
  check (total_paise = taxable_paise + tax_paise + round_off_paise)
);
create index credit_notes_bill_idx on app.credit_notes (bill_id);

create table app.credit_note_items (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  credit_note_id uuid not null,
  bill_item_id  uuid not null,
  quantity      int not null check (quantity > 0),
  taxable_paise bigint not null check (taxable_paise >= 0),
  foreign key (restaurant_id, credit_note_id) references app.credit_notes (restaurant_id, id),
  foreign key (restaurant_id, bill_item_id)   references app.bill_items (restaurant_id, id)
);

create table app.refunds (
  id            uuid primary key,
  restaurant_id uuid not null,
  branch_id     uuid not null,
  payment_id    uuid not null,
  credit_note_id uuid,                            -- empty only for excess money returned
  amount_paise  bigint not null check (amount_paise > 0),
  method        app.payment_method not null,
  status        app.payment_status not null,
  reason        text not null,
  provider_refund_id text,
  shift_id      uuid,
  requested_by_staff_id uuid not null,
  approved_by_staff_id  uuid not null,
  idempotency_key uuid not null,
  business_date date not null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (restaurant_id, idempotency_key),
  unique (payment_id, provider_refund_id),
  foreign key (restaurant_id, branch_id)  references app.branches (restaurant_id, id),
  foreign key (restaurant_id, payment_id) references app.payments (restaurant_id, id),
  foreign key (restaurant_id, credit_note_id) references app.credit_notes (restaurant_id, id),
  foreign key (restaurant_id, shift_id) references app.cash_shifts (restaurant_id, id),
  foreign key (restaurant_id, requested_by_staff_id) references app.staff_members (restaurant_id, id),
  foreign key (restaurant_id, approved_by_staff_id)  references app.staff_members (restaurant_id, id)
);

-- Guard 1: an issued bill is frozen. The only change allowed is voiding it.
create function app.guard_issued_bill() returns trigger language plpgsql as $$
declare mutable text[] := array['status','void_reason','voided_at','voided_by_staff_id','updated_at'];
begin
  if old.status = 'void' then raise exception 'BILL_IS_VOID'; end if;
  if old.status = 'issued' then
    if new.status = 'draft' or (to_jsonb(new) - mutable) <> (to_jsonb(old) - mutable) then
      raise exception 'ISSUED_BILL_IS_IMMUTABLE';
    end if;
    if new.status = 'void' and exists (
         select 1 from app.payments where bill_id = old.id and status = 'succeeded') then
      raise exception 'PAID_BILL_NEEDS_CREDIT_NOTE';
    end if;
  end if;
  return new;
end $$;
create trigger guard_issued_bill before update on app.bills
  for each row execute function app.guard_issued_bill();

create function app.guard_bill_children() returns trigger language plpgsql as $$
declare v_bill uuid; v_status app.bill_status;
begin
  v_bill := case when tg_op = 'DELETE' then old.bill_id else new.bill_id end;
  select status into v_status from app.bills where id = v_bill for update;
  if v_status is distinct from 'draft' then
    raise exception 'ISSUED_BILL_IS_IMMUTABLE';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
create trigger guard_draft before insert or update or delete on app.bill_items
  for each row execute function app.guard_bill_children();
create trigger guard_draft before insert or update or delete on app.bill_taxes
  for each row execute function app.guard_bill_children();
create trigger guard_draft before insert or update or delete on app.bill_discounts
  for each row execute function app.guard_bill_children();

-- Guard 2: a dish cannot be billed twice, even across split bills or two tills.
create function app.guard_billed_quantity() returns trigger language plpgsql as $$
declare v_sellable int; v_billed int;
begin
  select i.quantity - i.cancelled_quantity into v_sellable
  from app.order_items i join app.orders o on o.id = i.order_id
  where i.id = new.order_item_id and o.status = 'confirmed'
  for update of i;
  select coalesce(sum(bi.quantity), 0) into v_billed
  from app.bill_items bi join app.bills b on b.id = bi.bill_id
  where bi.order_item_id = new.order_item_id and b.status <> 'void' and bi.id <> new.id;
  if v_sellable is null or v_billed + new.quantity > v_sellable then
    raise exception 'ITEM_ALREADY_BILLED';
  end if;
  return new;
end $$;
create trigger guard_quantity before insert or update on app.bill_items
  for each row execute function app.guard_billed_quantity();

create function app.guard_cancel_after_billing() returns trigger language plpgsql as $$
begin
  if new.quantity - new.cancelled_quantity < (
       select coalesce(sum(bi.quantity), 0)
       from app.bill_items bi join app.bills b on b.id = bi.bill_id
       where bi.order_item_id = new.id and b.status <> 'void') then
    raise exception 'ITEM_IS_ON_A_BILL';
  end if;
  return new;
end $$;
create trigger guard_cancel before update of quantity, cancelled_quantity on app.order_items
  for each row execute function app.guard_cancel_after_billing();

-- Guard 3: a bill cannot collect more than its total, however many tills try, and a
-- received payment cannot be edited. Late gateway money is still recorded, flagged
-- is_excess, and then refunded.
create function app.guard_payment() returns trigger language plpgsql as $$
declare v_total bigint; v_status app.bill_status; v_paid bigint;
begin
  if tg_op = 'UPDATE' and old.status = 'succeeded' then
    if (to_jsonb(new) - array['reference','updated_at'])
       <> (to_jsonb(old) - array['reference','updated_at']) then
      raise exception 'RECEIVED_PAYMENT_IS_IMMUTABLE';
    end if;
    return new;
  end if;
  if new.status = 'succeeded' and not new.is_excess then
    select total_paise, status into v_total, v_status
    from app.bills where id = new.bill_id for update;
    if v_status is distinct from 'issued' then raise exception 'BILL_NOT_PAYABLE'; end if;
    select coalesce(sum(amount_paise), 0) into v_paid from app.payments
    where bill_id = new.bill_id and status = 'succeeded' and not is_excess and id <> new.id;
    if v_paid + new.amount_paise > v_total then raise exception 'BILL_OVERPAID'; end if;
  end if;
  return new;
end $$;
create trigger guard_payment before insert or update on app.payments
  for each row execute function app.guard_payment();

-- Guard 4: credit notes cannot exceed the bill; refunds cannot exceed the payment.
create function app.guard_credit_note() returns trigger language plpgsql as $$
declare v_total bigint; v_credited bigint;
begin
  select total_paise into v_total from app.bills
  where id = new.bill_id and status = 'issued' for update;
  select coalesce(sum(total_paise), 0) into v_credited
  from app.credit_notes where bill_id = new.bill_id;
  if v_total is null or v_credited + new.total_paise > v_total then
    raise exception 'CREDIT_EXCEEDS_BILL';
  end if;
  return new;
end $$;
create trigger guard_credit_note before insert on app.credit_notes
  for each row execute function app.guard_credit_note();

create function app.guard_refund() returns trigger language plpgsql as $$
declare v_paid bigint; v_refunded bigint;
begin
  if new.status in ('failed','cancelled') then return new; end if;
  select amount_paise + tip_paise into v_paid from app.payments
  where id = new.payment_id and status = 'succeeded' for update;
  select coalesce(sum(amount_paise), 0) into v_refunded from app.refunds
  where payment_id = new.payment_id and status not in ('failed','cancelled') and id <> new.id;
  if v_paid is null or v_refunded + new.amount_paise > v_paid then
    raise exception 'REFUND_EXCEEDS_PAYMENT';
  end if;
  return new;
end $$;
create trigger guard_refund before insert or update on app.refunds
  for each row execute function app.guard_refund();

call app.protect_tenant_table('app.customers');
call app.protect_tenant_table('app.discounts');
call app.protect_tenant_table('app.invoice_series');
call app.protect_tenant_table('app.bills');
call app.protect_tenant_table('app.bill_items',     can_delete => true);
call app.protect_tenant_table('app.bill_taxes',     can_delete => true);
call app.protect_tenant_table('app.bill_discounts', can_delete => true);
call app.protect_tenant_table('app.cash_shifts');
call app.protect_tenant_table('app.cash_movements', can_update => false);
call app.protect_tenant_table('app.payment_accounts');
call app.protect_tenant_table('app.payments');
call app.protect_tenant_table('app.payment_webhook_events');
call app.protect_tenant_table('app.credit_notes',      can_update => false);
call app.protect_tenant_table('app.credit_note_items', can_update => false);
call app.protect_tenant_table('app.refunds');
-- Postgres needs UPDATE rights for SELECT ... FOR UPDATE; every table locked above has them.

create view app.v_bill_balance with (security_invoker = true) as
select b.id as bill_id, b.restaurant_id, b.branch_id, b.table_session_id, b.total_paise,
       coalesce(p.paid, 0)::bigint as paid_paise,
       (b.total_paise - coalesce(p.paid, 0))::bigint as due_paise
from app.bills b
left join lateral (select sum(amount_paise) as paid from app.payments
  where bill_id = b.id and status = 'succeeded' and not is_excess) p on true
where b.status = 'issued';
grant select on app.v_bill_balance to app_api, app_worker;

create function app.resolve_webhook(p_path_token text)
returns table (payment_account_id uuid, restaurant_id uuid)
language sql stable security definer set search_path = '' as $$
  select a.id, a.restaurant_id from app.payment_accounts a
  where a.webhook_path_token = p_path_token
$$;
create function app.resolve_receipt(p_public_token text)
returns table (bill_id uuid, restaurant_id uuid)
language sql stable security definer set search_path = '' as $$
  select b.id, b.restaurant_id from app.bills b
  where b.public_token = p_public_token and b.status = 'issued'
$$;
grant execute on function app.take_document_number(uuid), app.resolve_webhook(text),
  app.resolve_receipt(text) to app_api, app_worker;
