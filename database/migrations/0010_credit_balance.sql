-- 0010 · What a bill still asks for, once credit notes and refunds exist.   Ships in Phase 6
--
-- A bill asks for its total less what credit notes gave back. Money that was refunded no
-- longer counts as paid. So:  due = total - credited - (paid - refunded).
-- Below zero, the guest is owed money: a refund is needed.

create function app.bill_credited(p_bill uuid) returns bigint
language sql stable set search_path = '' as $$
  select coalesce(sum(total_paise), 0)::bigint from app.credit_notes where bill_id = p_bill
$$;

-- Payments that count towards a bill, less what was handed back from them.
create function app.bill_paid_net(p_bill uuid, p_except uuid default null) returns bigint
language sql stable set search_path = '' as $$
  select (coalesce(sum(p.amount_paise), 0) - coalesce(sum(r.refunded), 0))::bigint
  from app.payments p
  left join lateral (
    select sum(amount_paise) as refunded from app.refunds
    where payment_id = p.id and status not in ('failed','cancelled')
  ) r on true
  where p.bill_id = p_bill and p.status = 'succeeded' and not p.is_excess
    and p.id is distinct from p_except
$$;
grant execute on function app.bill_credited(uuid), app.bill_paid_net(uuid, uuid) to app_api, app_worker;

-- Guard 3 again: a payment may not take a bill past what it still asks for.
create or replace function app.guard_payment() returns trigger language plpgsql as $$
declare v_total bigint; v_status app.bill_status;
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
    if app.bill_paid_net(new.bill_id, new.id) + new.amount_paise > v_total - app.bill_credited(new.bill_id) then
      raise exception 'BILL_OVERPAID';
    end if;
  end if;
  return new;
end $$;

create or replace view app.v_bill_balance with (security_invoker = true) as
select b.id as bill_id, b.restaurant_id, b.branch_id, b.table_session_id, b.total_paise,
       app.bill_paid_net(b.id) as paid_paise,
       greatest(b.total_paise - app.bill_credited(b.id) - app.bill_paid_net(b.id), 0)::bigint as due_paise
from app.bills b
where b.status = 'issued';
