-- 0011 · Finding gateway payments that are still waiting.   Ships in Phase 6
--
-- The job that asks the gateway about missing webhooks runs before any tenant is known. Like
-- resolve_webhook, this door through row security returns only ids, nothing to read.

create function app.gateway_payments_to_check(p_older_than interval)
returns table (payment_id uuid, restaurant_id uuid)
language sql stable security definer set search_path = '' as $$
  select p.id, p.restaurant_id from app.payments p
  where p.status in ('initiated', 'pending')
    and p.payment_account_id is not null
    and p.created_at < now() - p_older_than
  order by p.created_at
  limit 500
$$;
grant execute on function app.gateway_payments_to_check(interval) to app_api, app_worker;
