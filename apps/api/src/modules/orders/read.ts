import type { StaffOrder } from '@pos/contracts';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';

type Loaded = StaffOrder & { guest_session_id: string | null; waiting_seconds: number };

/** Orders with their dishes, in the order of `ids`. */
export async function loadOrders(tx: Tx, ids: string[]): Promise<Loaded[]> {
  if (!ids.length) return [];
  const orders = await tx
    .selectFrom('orders as o')
    .leftJoin('staff_members as s', 's.id', 'o.decided_by_staff_id')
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
      sql<number>`extract(epoch from now() - o.placed_at)::int`.as('waiting_seconds'),
      // The table where the party sits, or sat last.
      sql<string>`(
        select t.label from app.table_session_tables st
        join app.dining_tables t on t.id = st.table_id
        where st.session_id = o.table_session_id
        order by st.released_at is null desc, st.attached_at desc limit 1)`.as('table'),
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
      sql<number>`i.quantity - i.cancelled_quantity`.as('quantity'),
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
        options: i.options,
        instructions: i.instructions,
        total_paise: Number(i.total_paise),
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

export const forGuest = ({ guest_session_id, table, source, decided_by, ...order }: Loaded, guestId: string) => ({
  ...order,
  mine: guest_session_id === guestId,
});
