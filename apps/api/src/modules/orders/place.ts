import { type guestOrderBody, isAvailable, isServed, type Menu } from '@pos/contracts';
import { type InsertObject, sql } from 'kysely';
import type { z } from 'zod';
import type { Tx } from '../../db/index.ts';
import type { DB } from '../../db/types.ts';
import { AppError } from '../../http/errors.ts';
import type { GuestAuth } from '../../http/routes.ts';
import { sha256 } from '../../http/secrets.ts';
import { openVisit } from '../floor/index.ts';
import { sendToKitchen } from '../kitchen/index.ts';

type Cart = z.output<typeof guestOrderBody>;
type Branch = {
  approval_mode: 'approve_all' | 'approve_first' | 'auto';
  max_order_paise: number;
  prices_include_tax: boolean;
  /** Time of day in the branch, like '18:30'. */
  clock: string;
};

const PER_PHONE = 5;
const PER_TABLE = 20;

/**
 * Turns a cart into an order. Everything about one table happens one after the other,
 * because the first step locks the table. docs/architecture/05, section 5.4.
 */
export async function placeGuestOrder(
  tx: Tx,
  guest: GuestAuth,
  cart: Cart,
  /** Read only when needed: a repeated request gets its order without any further check. */
  load: { branch: () => Promise<Branch>; menu: () => Promise<Menu> },
): Promise<{
  id: string;
  visitId: string | null;
  created: 'pending_approval' | 'confirmed' | null;
  /** The visit this phone belonged to before, when the order put it into another one. */
  leftVisitId: string | null;
}> {
  const { tableId, visitId: before } = await lockGuestTable(tx, guest);

  const first = await tx
    .selectFrom('orders')
    .where('client_request_id', '=', cart.client_request_id)
    .select(['id', 'guest_session_id', 'table_session_id'])
    .executeTakeFirst();
  if (first) {
    if (first.guest_session_id !== guest.guest_session_id) {
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This order key belongs to someone else.');
    }
    return { id: first.id, visitId: first.table_session_id, created: null, leftVisitId: null };
  }

  const branch = await load.branch();
  const live = await liveVisit(tx, guest, tableId);
  const hash = cartHash(cart.items);
  await requireReasonable(tx, guest, live?.id ?? null, hash, cart.confirm_repeat);

  const lines = priceCart(cart.items, await load.menu(), branch.clock);
  const total = totalOf(lines);
  if (total !== cart.expected_total_paise) {
    throw new AppError(409, 'PRICE_CHANGED', 'Prices have changed. Please check your order again.', {
      total_paise: total,
    });
  }

  const visit =
    live ??
    (await openVisit(tx, {
      restaurant_id: guest.restaurant_id,
      branch_id: guest.branch_id,
      table_id: tableId,
      opened_via: 'qr',
      opened_by_staff_id: null,
      guest_count: null,
    }));
  await tx
    .updateTable('guest_sessions')
    .set({ table_session_id: visit.id })
    .where('id', '=', guest.guest_session_id)
    .execute();

  const trusted =
    branch.approval_mode === 'auto' ||
    (branch.approval_mode === 'approve_first' && Boolean(live) && (await hasConfirmedOrder(tx, visit.id)));
  const status = trusted && total <= branch.max_order_paise ? 'confirmed' : 'pending_approval';

  const order = await insertOrder(tx, lines, branch.prices_include_tax, {
    restaurant_id: guest.restaurant_id,
    branch_id: guest.branch_id,
    table_session_id: visit.id,
    guest_session_id: guest.guest_session_id,
    source: 'qr',
    status,
    client_request_id: cart.client_request_id,
    cart_hash: hash,
    decided_at: status === 'confirmed' ? sql<Date>`now()` : null,
  });
  if (status === 'confirmed') await sendToKitchen(tx, [order.id]);
  return {
    id: order.id,
    visitId: visit.id,
    created: status,
    leftVisitId: before && before !== visit.id ? before : null,
  };
}

type Lines = ReturnType<typeof priceCart>;
export const totalOf = (lines: Lines) =>
  lines.reduce((sum, l) => sum + l.quantity * (l.unit_price_paise + l.modifiers_paise), 0);

/** Writes an order with its dishes and choices, under the next number of the day. */
export async function insertOrder(
  tx: Tx,
  lines: Lines,
  pricesIncludeTax: boolean,
  values: Omit<InsertObject<DB, 'orders'>, 'business_date' | 'order_no'> & { branch_id: string; restaurant_id: string },
) {
  const order = await tx
    .insertInto('orders')
    .values({
      ...values,
      business_date: businessDate(values.branch_id),
      order_no: sql<number>`app.next_counter(${values.branch_id}::uuid, ${businessDate(values.branch_id)}, 'order')`,
    })
    .returning(['id', 'order_no'])
    .executeTakeFirstOrThrow();
  const items = await tx
    .insertInto('order_items')
    .values(
      lines.map(({ options, ...line }, line_no) => ({
        ...line,
        line_no,
        restaurant_id: values.restaurant_id,
        order_id: order.id,
        price_includes_tax: pricesIncludeTax,
        tax_group_id: taxGroupOf(line.menu_item_id),
      })),
    )
    .returning(['id', 'line_no'])
    .execute();
  const options = items.flatMap((item) =>
    (lines[item.line_no]?.options ?? []).map((option) => ({
      ...option,
      restaurant_id: values.restaurant_id,
      order_item_id: item.id,
    })),
  );
  if (options.length) await tx.insertInto('order_item_modifiers').values(options).execute();
  return order;
}

export const businessDate = (branchId: string) => sql<string>`(
  select app.business_date(now(), b.timezone, b.business_day_start) from app.branches b where b.id = ${branchId})`;

/** The dish decides, then its category, then the restaurant. Null when no tax was set up. */
const taxGroupOf = (dishId: string) => sql<string | null>`(
  select coalesce(i.tax_group_id, c.tax_group_id, (select g.id from app.tax_groups g where g.is_default))
  from app.menu_items i join app.menu_categories c on c.id = i.category_id where i.id = ${dishId})`;

/**
 * Locks the table of the party, which staff may have moved or joined with another, or the
 * one whose code was scanned. Read again after the lock until nothing moved meanwhile, so
 * a phone that knew an old visit never opens a second one.
 */
export async function lockGuestTable(tx: Tx, guest: GuestAuth) {
  const locked = new Set<string>();
  for (;;) {
    const seat = await guestSeat(tx, guest);
    if (locked.has(seat.tableId)) return seat;
    await tx.selectFrom('dining_tables').where('id', '=', seat.tableId).select('id').forUpdate().execute();
    locked.add(seat.tableId);
  }
}

async function guestSeat(tx: Tx, guest: GuestAuth) {
  const own = await tx
    .selectFrom('guest_sessions')
    .where('id', '=', guest.guest_session_id)
    .select('table_session_id')
    .executeTakeFirstOrThrow();
  const visitId = own.table_session_id;
  const live = visitId
    ? await tx
        .selectFrom('table_session_tables')
        .where('session_id', '=', visitId)
        .where('released_at', 'is', null)
        .orderBy(sql`table_id = ${guest.table_id}`, 'desc') // the table whose code was scanned, if it still counts
        .orderBy('attached_at')
        .select('table_id')
        .executeTakeFirst()
    : undefined;
  return { tableId: live?.table_id ?? guest.table_id, visitId };
}

async function liveVisit(tx: Tx, guest: GuestAuth, tableId: string) {
  const live = await tx
    .selectFrom('table_sessions as s')
    .innerJoin('table_session_tables as t', 't.session_id', 's.id')
    .where('t.table_id', '=', tableId)
    .where('t.released_at', 'is', null)
    .where('s.status', 'in', ['open', 'billing'])
    .select(['s.id', 's.status'])
    .forUpdate('s')
    .executeTakeFirst();
  // Read after the lock: staff may have closed this guest's visit while the order waited.
  const own = await tx
    .selectFrom('guest_sessions as g')
    .innerJoin('table_sessions as s', 's.id', 'g.table_session_id')
    .where('g.id', '=', guest.guest_session_id)
    .select('s.status')
    .executeTakeFirst();
  if (own && (own.status === 'closed' || own.status === 'merged')) {
    throw new AppError(409, 'SESSION_CLOSED', 'This visit has ended. Scan the code again to start a new order.');
  }
  if (live?.status === 'billing') {
    throw new AppError(409, 'BILL_IN_PROGRESS', 'The bill is being prepared. Please ask our staff to add something.');
  }
  return live;
}

async function requireReasonable(
  tx: Tx,
  guest: GuestAuth,
  visitId: string | null,
  hash: Buffer,
  confirmRepeat: boolean,
) {
  const recent = await tx
    .selectFrom('orders')
    .where('guest_session_id', '=', guest.guest_session_id)
    .where('created_at', '>', sql<Date>`now() - interval '10 minutes'`)
    .select([
      'cart_hash',
      sql<boolean>`created_at > now() - interval '60 seconds' and status <> 'rejected'`.as('fresh'),
    ])
    .execute();
  const tooMany = () =>
    new AppError(429, 'TOO_MANY_ORDERS', 'Many orders in a short time. Please order the rest with our staff.');
  if (recent.length >= PER_PHONE) throw tooMany();
  if (visitId) {
    const { count } = await tx
      .selectFrom('orders')
      .where('table_session_id', '=', visitId)
      .where('placed_at', '>', sql<Date>`now() - interval '10 minutes'`)
      .select(sql<number>`count(*)::int`.as('count'))
      .executeTakeFirstOrThrow();
    if (count >= PER_TABLE) throw tooMany();
  }
  if (!confirmRepeat && recent.some((o) => o.fresh && hash.equals(o.cart_hash))) {
    throw new AppError(409, 'POSSIBLE_REPEAT', 'You sent the same order a moment ago. Do you want it again?');
  }
}

const hasConfirmedOrder = async (tx: Tx, visitId: string) =>
  Boolean(
    await tx
      .selectFrom('orders')
      .where('table_session_id', '=', visitId)
      .where('status', '=', 'confirmed')
      .select('id')
      .executeTakeFirst(),
  );

export const cartHash = (items: Cart['items']) =>
  sha256(
    items
      .map((i) => JSON.stringify([i.variant_id, i.quantity, [...i.option_ids].sort(), i.instructions]))
      .sort()
      .join('\n'),
  );

/**
 * Prices come from the menu as it is now. The guest's phone only names what it wants.
 * `clock` null: staff, who may serve outside a category's hours.
 */
export function priceCart(cart: Cart['items'], menu: Menu, clock: string | null) {
  const categories = new Map(menu.categories.map((c) => [c.id, c]));
  const groups = new Map(menu.modifier_groups.map((g) => [g.id, g]));
  const byVariant = new Map(
    menu.dishes.flatMap((dish) => dish.variants.map((variant) => [variant.id, { dish, variant }] as const)),
  );
  const gone = new Set<string>();
  const unavailable: string[] = [];

  const lines = cart.flatMap((item) => {
    const match = byVariant.get(item.variant_id);
    const category = match && categories.get(match.dish.category_id);
    if (!match || !category || !isAvailable(match.dish) || (clock !== null && !isServed(category, clock))) {
      if (match) gone.add(match.dish.name);
      unavailable.push(item.variant_id);
      return [];
    }
    const { dish, variant } = match;
    const chosen = new Set(item.option_ids);
    const options = dish.modifier_group_ids.flatMap((id) => {
      const group = groups.get(id);
      if (!group) return [];
      const picked = group.options.filter((o) => chosen.delete(o.id));
      if (picked.length < group.min_select || picked.length > group.max_select) throw choicesChanged(dish.name, item);
      return picked.map((o) => ({
        option_id: o.id,
        group_name: group.name,
        option_name: o.name,
        price_paise: o.price_paise,
      }));
    });
    if (chosen.size) throw choicesChanged(dish.name, item);
    return {
      menu_item_id: dish.id,
      variant_id: variant.id,
      item_name: dish.name,
      variant_name: variant.name,
      food_type: dish.food_type,
      unit_price_paise: variant.price_paise,
      modifiers_paise: options.reduce((sum, o) => sum + o.price_paise, 0),
      quantity: item.quantity,
      instructions: item.instructions,
      options,
    };
  });
  if (unavailable.length) {
    const message = gone.size ? `No longer available: ${[...gone].join(', ')}.` : 'The menu has changed.';
    throw new AppError(409, 'ITEM_UNAVAILABLE', message, { variant_ids: unavailable });
  }
  return lines;
}

const choicesChanged = (dish: string, item: Cart['items'][number]) =>
  new AppError(409, 'CHOICES_CHANGED', `The choices for ${dish} have changed. Please add it again.`, {
    variant_ids: [item.variant_id],
  });
