-- 0001 · Foundation: schema, database roles, helpers.           Ships in Phase 1
-- Target: PostgreSQL 17 (Supabase). Run as the migration owner, never as the app.

create extension if not exists btree_gist;

-- Not "public": Supabase's auto-generated REST API must never see these tables.
create schema if not exists app;

-- Login passwords are set outside migrations. None of these may bypass RLS.
do $$ begin
  if not exists (select from pg_roles where rolname = 'app_api') then
    create role app_api login nobypassrls;        -- POS + customer QR requests
  end if;
  if not exists (select from pg_roles where rolname = 'app_worker') then
    create role app_worker login nobypassrls;     -- background jobs
  end if;
  if not exists (select from pg_roles where rolname = 'app_platform') then
    create role app_platform login nobypassrls;   -- Super Admin module
  end if;
end $$;

grant usage on schema app to app_api, app_worker, app_platform;
-- Deliberately not "in schema app": a per-schema default cannot take away the
-- built-in right of PUBLIC to execute new functions. Only the global form can.
alter default privileges revoke execute on functions from public;

-- The tenant of the current transaction. The API runs, first in every transaction:
--   select set_config('app.restaurant_id', $1, true);
-- Unset gives NULL, and "restaurant_id = NULL" matches nothing: it fails closed.
create function app.current_restaurant_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.restaurant_id', true), '')::uuid
$$;

create function app.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- A bill at 00:40 belongs to the previous evening's business.
create function app.business_date(at_time timestamptz, tz text, day_start time)
returns date language sql stable as $$
  select ((at_time at time zone tz) - day_start::interval)::date
$$;

grant execute on function app.current_restaurant_id(),
  app.business_date(timestamptz, text, time) to app_api, app_worker, app_platform;

-- Every tenant table goes through this, so RLS cannot be half-applied.
-- DELETE is withheld unless asked for: business records are cancelled, not removed.
create procedure app.protect_tenant_table(
  t regclass, tenant_column text default 'restaurant_id',
  can_update boolean default true, can_delete boolean default false)
language plpgsql as $$
begin
  execute format('alter table %s enable row level security', t);
  execute format(
    'create policy tenant_isolation on %s to app_api, app_worker
       using (%I = (select app.current_restaurant_id()))
       with check (%I = (select app.current_restaurant_id()))',
    t, tenant_column, tenant_column);
  execute format('grant select, insert on %s to app_api, app_worker', t);
  if can_update then
    execute format('grant update on %s to app_api, app_worker', t);
  end if;
  if can_delete then
    execute format('grant delete on %s to app_api, app_worker', t);
  end if;
  if exists (select from pg_attribute
             where attrelid = t and attname = 'updated_at' and not attisdropped) then
    execute format('create trigger touch before update on %s
                    for each row execute function app.touch_updated_at()', t);
  end if;
end $$;
