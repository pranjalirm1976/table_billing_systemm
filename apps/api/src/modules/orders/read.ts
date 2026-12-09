import type { StaffOrder } from '@pos/contracts';
import { type RawBuilder, sql } from 'kysely';
import type { Tx } from '../../db/index.ts';

type Loaded = StaffOrder & { guest_session_id: string | null; waiting_seconds: number };

/**
 * The tables where the party sits, or sat when it left: closing does not rename them.
 * Those are the ones freed by the closing itself, at its `now()`: a move that committed
 * while the closing waited has a later time, so "the latest release" would be wrong.
 */
export const tablesOf = (visitId: RawBuilder<unknown> | ReturnType<typeof sql.ref>) => sql<string>`coalesce((
  select string_agg(t.label, ' + ' order by length(t.label), t.label)
  from app.table_session_tables st
  join app.dining_tables t on t.id = st.table_id
  join app.table_sessions v on v.id = st.session_id
  where st.session_id = ${visitId}
    and st.released_at is not distinct from v.closed_at), '')`;

/** Orders with their dishes, in the order of `ids`. */
export async function loadOrders(tx: Tx, ids: string[]): Promise<Loaded[]> {
  if (!ids.length) return [];
  const orders = await tx
    .selectFrom('orders as o')
    .leftJoin('staff_members as s', 's.id', 'o.decided_by_staff_id')
    .leftJoin('staff_members as c', 'c.id', 'o.created_by_staff_id')
    .where('o.id', 'in', ids)
    .select([
      'o.id',
      'o.order_no',
      'o.status',
      'o.status_reason',
      'o.placed_at',
      'o.source',
      'o.guest_session_id',
      's.display_name as decided_by',
      'c.display_name as taken_by',
      sql<number>`extract(epoch from now() - o.placed_at)::int`.as('waiting_seconds'),
      tablesOf(sql.ref('o.table_session_id')).as('table'),
    ])
    .execute();
  const items = await tx
    .selectFrom('order_items as i')
    .where('i.order_id', 'in', ids)
    .orderBy('i.line_no')
    .select([
      'i.id',
      'i.order_id',
      'i.item_name',
      'i.variant_name',
      'i.food_type',
      'i.instructions',
      'i.prep_status',
      sql<number>`i.quantity - i.cancelled_quantity`.as('quantity'),
      'i.cancelled_quantity',
      sql<string | null>`(
        select string_agg(distinct x.reason, ', ') from app.order_item_cancellations x
        where x.order_item_id = i.id)`.as('cancel_reason'),
      sql<string>`(i.quantity - i.cancelled_quantity) * (i.unit_price_paise + i.modifiers_paise)`.as('total_paise'),
      sql<string[]>`array(
        select m.option_name from app.order_item_modifiers m
        where m.order_item_id = i.id order by m.group_name, m.option_name)`.as('options'),
    ])
    .execute();

  const itemsOf = Map.groupBy(items, (i) => i.order_id);
  const loaded = new Map(
    orders.map((order) => {
      const own = (itemsOf.get(order.id) ?? []).map((i) => ({
        id: i.id,
        name: i.item_name,
        size: i.variant_name === 'Regular' ? null : i.variant_name,
        food_type: i.food_type,
        quantity: i.quantity,
        cancelled: i.cancelled_quantity ? { quantity: i.cancelled_quantity, reason: i.cancel_reason ?? '' } : null,
        options: i.options,
        instructions: i.instructions,
        total_paise: Number(i.total_paise),
        status: i.prep_status,
      }));
      return [
        order.id,
        {
          ...order,
          placed_at: order.placed_at.toISOString(),
          total_paise: own.reduce((sum, i) => sum + i.total_paise, 0),
          items: own,
        },
      ];
    }),
  );
  return ids.flatMap((id) => loaded.get(id) ?? []);
}

export const forStaff = ({ guest_session_id, waiting_seconds, ...order }: Loaded): StaffOrder => order;

export const forGuest = (
  { guest_session_id, table, source, decided_by, taken_by, ...order }: Loaded,
  guestId: string,
) => ({
  ...order,
  mine: guest_session_id === guestId,
});
