// Money received, and the cash drawer it went into.
import type { CashShift } from '@pos/contracts';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import { AppError } from '../../http/errors.ts';
import type { StaffAuth } from '../../http/session.ts';

/** The shift open on this device: cash needs a drawer that someone will count. */
export async function openShiftOf(tx: Tx, auth: StaffAuth) {
  if (!auth.deviceId) return null;
  return (
    (await tx
      .selectFrom('cash_shifts')
      .where('device_id', '=', auth.deviceId)
      .where('closed_at', 'is', null)
      .select(['id', 'branch_id'])
      .executeTakeFirst()) ?? null
  );
}

export const noShift = () =>
  new AppError(409, 'NO_SHIFT', 'Open the cash drawer on this device first: Shift, then Open.');

/** What a visit still lacks before it can close: dishes not billed, and money not received. */
export async function outstanding(tx: Tx, visitId: string) {
  const row = await tx
    .selectFrom('table_sessions as v')
    .where('v.id', '=', visitId)
    .select([
      sql<number>`(select coalesce(sum(i.quantity - i.cancelled_quantity), 0) - coalesce((
          select sum(bi.quantity) from app.bill_items bi join app.bills b on b.id = bi.bill_id
          where b.table_session_id = v.id and b.status <> 'void'), 0)
        from app.order_items i join app.orders o on o.id = i.order_id
        where o.table_session_id = v.id and o.status = 'confirmed')::int`.as('unbilled_items'),
      sql<string>`coalesce((select sum(due_paise) from app.v_bill_balance where table_session_id = v.id), 0)`.as(
        'due_paise',
      ),
      sql<number>`(select count(*) from app.orders o
        where o.table_session_id = v.id and o.status = 'pending_approval')::int`.as('waiting'),
    ])
    .executeTakeFirstOrThrow();
  return { unbilledItems: row.unbilled_items, duePaise: Number(row.due_paise), waiting: row.waiting };
}

/** The money a shift's drawer should hold. */
export async function loadShifts(
  tx: Tx,
  where: { ids?: string[]; deviceId?: string; open?: boolean },
): Promise<CashShift[]> {
  let query = tx
    .selectFrom('cash_shifts as c')
    .innerJoin('devices as d', 'd.id', 'c.device_id')
    .innerJoin('staff_members as o', 'o.id', 'c.opened_by_staff_id')
    .leftJoin('staff_members as x', 'x.id', 'c.closed_by_staff_id');
  if (where.ids) query = query.where('c.id', 'in', where.ids);
  if (where.deviceId) query = query.where('c.device_id', '=', where.deviceId);
  if (where.open) query = query.where('c.closed_at', 'is', null);
  const rows = await query
    .orderBy('c.opened_at', 'desc')
    .select([
      'c.id',
      'd.name as device',
      'o.display_name as opened_by',
      'c.opened_at',
      'c.opening_float_paise',
      'c.counted_cash_paise',
      'c.closed_at',
      'x.display_name as closed_by',
      'c.closing_note',
      sql<string>`coalesce((select sum(p.amount_paise) from app.payments p
        where p.shift_id = c.id and p.method = 'cash' and p.status = 'succeeded'), 0)`.as('sales'),
      sql<string>`coalesce((select sum(p.tip_paise) from app.payments p
        where p.shift_id = c.id and p.method = 'cash' and p.status = 'succeeded'), 0)`.as('tips'),
      sql<string>`coalesce((select sum(m.amount_paise) from app.cash_movements m where m.shift_id = c.id), 0)`.as(
        'movements',
      ),
      sql<string>`coalesce((select sum(r.amount_paise) from app.refunds r
        where r.shift_id = c.id and r.method = 'cash' and r.status = 'succeeded'), 0)`.as('refunds'),
    ])
    .limit(50)
    .execute();
  return rows.map((r) => {
    const float = Number(r.opening_float_paise);
    const sales = Number(r.sales);
    const tips = Number(r.tips);
    const movements = Number(r.movements) - Number(r.refunds);
    return {
      id: r.id,
      device: r.device,
      opened_by: r.opened_by,
      opened_at: new Date(r.opened_at).toISOString(),
      opening_float_paise: float,
      cash_sales_paise: sales,
      cash_tips_paise: tips,
      movements_paise: movements,
      expected_cash_paise: float + sales + tips + movements,
      counted_cash_paise: r.counted_cash_paise === null ? null : Number(r.counted_cash_paise),
      closed_at: r.closed_at ? new Date(r.closed_at).toISOString() : null,
      closed_by: r.closed_by,
      closing_note: r.closing_note,
    };
  });
}
