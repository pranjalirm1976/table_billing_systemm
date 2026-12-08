-- 0004 · Event stream, audit log, idempotency, counters.         Ships in Phase 1

create table app.audit_logs (
  id            bigint generated always as identity primary key,
  restaurant_id uuid not null references app.restaurants(id),
  branch_id     uuid,
  actor_type    text not null check (actor_type in ('staff','guest','system','platform')),
  actor_id      uuid,
  approved_by   uuid,                             -- manager who entered a PIN
  device_id     uuid,
  action        text not null,                    -- 'bill.voided', 'discount.applied'
  entity_type   text not null,
  entity_id     uuid,
  before        jsonb,
  after         jsonb,
  reason        text,
  ip            inet,
  created_at    timestamptz not null default now()
);
create index audit_logs_recent_idx on app.audit_logs (restaurant_id, created_at desc);
create index audit_logs_entity_idx on app.audit_logs (restaurant_id, entity_type, entity_id);

-- One counter row per branch. The row lock is held until commit, so seq order is
-- commit order. A plain sequence would not do: transaction 8 can commit before 7,
-- and a client that has read up to 8 would never be given 7.
create table app.branch_event_counters (
  branch_id     uuid primary key,
  restaurant_id uuid not null,
  last_seq      bigint not null default 0,
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id)
);

create table app.domain_events (
  branch_id     uuid not null,
  seq           bigint not null,
  restaurant_id uuid not null,
  type          text not null,                    -- 'order.placed'
  entity_id     uuid,
  table_session_id uuid,                          -- filters a guest's own stream
  payload       jsonb not null default '{}',
  created_at    timestamptz not null default now(),
  primary key (branch_id, seq),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id)
);
create index domain_events_session_idx on app.domain_events (table_session_id, seq)
  where table_session_id is not null;
create index domain_events_cleanup_idx on app.domain_events (created_at);

-- Call LAST in a transaction: it serialises writers of one branch until commit.
create function app.emit_event(
  p_branch uuid, p_type text, p_entity uuid,
  p_session uuid default null, p_payload jsonb default '{}')
returns bigint language plpgsql as $$
declare v_seq bigint; v_restaurant uuid := app.current_restaurant_id();
begin
  insert into app.branch_event_counters as c (branch_id, restaurant_id, last_seq)
  values (p_branch, v_restaurant, 1)
  on conflict (branch_id) do update set last_seq = c.last_seq + 1
  returning last_seq into v_seq;

  insert into app.domain_events
    (branch_id, seq, restaurant_id, type, entity_id, table_session_id, payload)
  values (p_branch, v_seq, v_restaurant, p_type, p_entity, p_session, p_payload);

  perform pg_notify('branch_events', p_branch::text || ':' || v_seq::text);
  return v_seq;                                   -- NOTIFY is sent only on commit
end $$;

create table app.idempotency_keys (
  restaurant_id uuid not null references app.restaurants(id),
  scope         text not null,
  key           uuid not null,
  request_hash  bytea not null,
  status_code   int,
  response      jsonb,
  created_at    timestamptz not null default now(),
  primary key (restaurant_id, scope, key)
);
create index idempotency_cleanup_idx on app.idempotency_keys (created_at);

-- Human-friendly numbers that restart each business day ("Order 47").
create table app.branch_counters (
  restaurant_id uuid not null,
  branch_id     uuid not null,
  business_date date not null,
  kind          text not null check (kind in ('order','ticket')),
  value         int not null,
  primary key (branch_id, business_date, kind),
  foreign key (restaurant_id, branch_id) references app.branches (restaurant_id, id)
);

create function app.next_counter(p_branch uuid, p_date date, p_kind text)
returns int language sql as $$
  insert into app.branch_counters as c (restaurant_id, branch_id, business_date, kind, value)
  values (app.current_restaurant_id(), p_branch, p_date, p_kind, 1)
  on conflict (branch_id, business_date, kind) do update set value = c.value + 1
  returning value
$$;

call app.protect_tenant_table('app.audit_logs', can_update => false);
call app.protect_tenant_table('app.branch_event_counters');
call app.protect_tenant_table('app.domain_events', can_update => false);
call app.protect_tenant_table('app.idempotency_keys');
call app.protect_tenant_table('app.branch_counters');
grant execute on function app.emit_event(uuid, text, uuid, uuid, jsonb),
  app.next_counter(uuid, date, text) to app_api, app_worker;

-- Super Admin actions land in the restaurant's own audit log, where the owner sees them.
create policy platform_writes on app.audit_logs for insert to app_platform
  with check (actor_type = 'platform');
grant insert on app.audit_logs to app_platform;

-- Hourly housekeeping, across all restaurants. Running it twice changes nothing.
-- A subscription changes state only once 04:00 India time has passed since it ran out,
-- so no restaurant loses features in the middle of an evening.
create function app.run_maintenance(p_now timestamptz default now()) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_day_start timestamptz :=
    (app.business_date(p_now, 'Asia/Kolkata', '04:00') + time '04:00') at time zone 'Asia/Kolkata';
  v_past_due int; v_restricted int; v_events int;
begin
  update app.subscriptions set status = 'past_due',
    grace_until = current_period_end + interval '7 days'
  where status = 'active' and current_period_end < v_day_start;
  get diagnostics v_past_due = row_count;

  update app.subscriptions set status = 'restricted'
  where (status = 'trialing' and current_period_end < v_day_start)
     or (status = 'past_due' and coalesce(grace_until, current_period_end) < v_day_start);
  get diagnostics v_restricted = row_count;

  delete from app.domain_events where created_at < p_now - interval '48 hours';
  get diagnostics v_events = row_count;
  delete from app.idempotency_keys where created_at < p_now - interval '48 hours';
  delete from app.device_enrolment_codes where expires_at < p_now - interval '1 day';
  delete from app.staff_sessions
    where least(expires_at, revoked_at) < p_now - interval '30 days';
  delete from app.platform_sessions
    where least(expires_at, revoked_at) < p_now - interval '30 days';

  return jsonb_build_object('past_due', v_past_due, 'restricted', v_restricted,
                            'events_deleted', v_events);
end $$;
grant execute on function app.run_maintenance(timestamptz) to app_worker;
