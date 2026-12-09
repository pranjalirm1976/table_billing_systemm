// Kitchen tickets: one per order and station, made when the order is confirmed.
import type { KitchenTicket, PrepStatus, PrintLine } from '@pos/contracts';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import { tablesOf } from '../orders/index.ts';

const LIVE: PrepStatus[] = ['new', 'accepted', 'preparing', 'ready'];
export const UNDO_SECONDS = 60;

/**
 * Splits the dishes of confirmed orders by station, numbers a ticket for each, and queues
 * it for that station's printers. Dishes that already have a ticket are left alone, so
 * calling it twice for an order changes nothing.
 */
export async function sendToKitchen(tx: Tx, orderIds: string[]) {
  if (!orderIds.length) return [];
  const items = await tx
    .selectFrom('order_items as i')
    .innerJoin('orders as o', 'o.id', 'i.order_id')
    .where('i.order_id', 'in', orderIds)
    .where('o.status', '=', 'confirmed')
    .where('i.ticket_id', 'is', null)
    .where('i.prep_status', '!=', 'cancelled')
    .orderBy('i.order_id')
    .orderBy('i.line_no')
    .select([
      'i.id',
      'i.order_id',
      'o.restaurant_id',
      'o.branch_id',
      'o.business_date',
      // The dish's own station, else the default one. A station closed since is skipped.
      sql<string>`coalesce(
        (select s.id from app.branch_menu_items b
           join app.kitchen_stations s on s.id = b.station_id and s.is_active
          where b.branch_id = o.branch_id and b.menu_item_id = i.menu_item_id),
        (select s.id from app.kitchen_stations s where s.branch_id = o.branch_id and s.is_default))`.as('station_id'),
    ])
    .execute();

  const groups = Map.groupBy(items, (i) => `${i.order_id}:${i.station_id}`);
  const made: string[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    if (!first) continue;
    const ticket = await tx
      .insertInto('kitchen_tickets')
      .values({
        restaurant_id: first.restaurant_id,
        branch_id: first.branch_id,
        order_id: first.order_id,
        station_id: first.station_id,
        business_date: first.business_date,
        ticket_no: sql<number>`app.next_counter(${first.branch_id}::uuid, ${first.business_date}::date, 'ticket')`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await tx
      .updateTable('order_items')
      .set({ ticket_id: ticket.id })
      .where(
        'id',
        'in',
        group.map((i) => i.id),
      )
      .execute();
    made.push(ticket.id);
  }
  for (const ticket of await loadTickets(tx, { ids: made })) {
    await queueForStation(tx, ticket.station_id, 'kot', ticket.id, kotLines(ticket));
  }
  return made;
}

const STEPS = ['accepted', 'preparing', 'ready', 'served'] as const;
const ORDER: PrepStatus[] = ['new', 'accepted', 'preparing', 'ready', 'served'];

/** A ticket shows its slowest dish; the first time it reaches each step is kept. */
export async function refreshTickets(tx: Tx, ids: (string | null)[]) {
  const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))].sort();
  for (const id of unique) {
    const { slowest } = await tx
      .selectFrom('order_items')
      .where('ticket_id', '=', id)
      .select(
        sql<PrepStatus>`coalesce(min(prep_status) filter (where prep_status <> 'cancelled'), 'cancelled')`.as(
          'slowest',
        ),
      )
      .executeTakeFirstOrThrow();
    const at = ORDER.indexOf(slowest);
    const reached = Object.fromEntries(
      STEPS.filter((step) => at >= ORDER.indexOf(step)).map((step) => [
        `${step}_at`,
        sql<Date>`coalesce(${sql.ref(`${step}_at`)}, now())`,
      ]),
    );
    await tx
      .updateTable('kitchen_tickets')
      .set({ status: slowest, ...reached })
      .where('id', '=', id)
      .execute();
  }
}

type Filter = { ids?: string[]; branchId?: string; stationId?: string; live?: boolean; ready?: boolean };

/** Tickets as the kitchen sees them, oldest first. */
export async function loadTickets(tx: Tx, filter: Filter): Promise<KitchenTicket[]> {
  if (filter.ids && !filter.ids.length) return [];
  let query = tx
    .selectFrom('kitchen_tickets as k')
    .innerJoin('orders as o', 'o.id', 'k.order_id')
    .innerJoin('kitchen_stations as s', 's.id', 'k.station_id')
    .leftJoin('staff_members as c', 'c.id', 'o.created_by_staff_id')
    .orderBy('k.created_at')
    .orderBy('k.ticket_no')
    .select([
      'k.id',
      'k.ticket_no',
      'o.order_no',
      'k.station_id',
      's.name as station',
      tablesOf(sql.ref('o.table_session_id')).as('table'),
      'c.display_name as taken_by',
      'k.status',
      'k.created_at',
      'k.ready_at',
      sql<Date | null>`case when (k.undo->>'at')::timestamptz > now() - make_interval(secs => ${UNDO_SECONDS})
        then (k.undo->>'at')::timestamptz + make_interval(secs => ${UNDO_SECONDS}) end`.as('undo_until'),
    ]);
  if (filter.ids) query = query.where('k.id', 'in', filter.ids);
  if (filter.branchId) query = query.where('k.branch_id', '=', filter.branchId);
  if (filter.stationId) query = query.where('k.station_id', '=', filter.stationId);
  if (filter.live) query = query.where('k.status', 'in', LIVE);
  if (filter.ready) query = query.where('k.status', '=', 'ready');
  const tickets = await query.execute();
  if (!tickets.length) return [];

  const items = await tx
    .selectFrom('order_items as i')
    .where(
      'i.ticket_id',
      'in',
      tickets.map((t) => t.id),
    )
    .orderBy('i.line_no')
    .select([
      'i.id',
      'i.ticket_id',
      'i.item_name',
      'i.variant_name',
      'i.food_type',
      'i.instructions',
      'i.prep_status',
      sql<number>`i.quantity - i.cancelled_quantity`.as('quantity'),
      'i.cancelled_quantity',
      sql<string[]>`array(
        select m.option_name from app.order_item_modifiers m
        where m.order_item_id = i.id order by m.group_name, m.option_name)`.as('options'),
    ])
    .execute();
  const itemsOf = Map.groupBy(items, (i) => i.ticket_id);
  return tickets.map((t) => ({
    ...t,
    created_at: t.created_at.toISOString(),
    ready_at: t.ready_at?.toISOString() ?? null,
    undo_until: t.undo_until ? new Date(t.undo_until).toISOString() : null,
    items: (itemsOf.get(t.id) ?? []).map((i) => ({
      id: i.id,
      name: i.item_name,
      size: i.variant_name === 'Regular' ? null : i.variant_name,
      food_type: i.food_type,
      options: i.options,
      instructions: i.instructions,
      quantity: i.quantity,
      cancelled_quantity: i.cancelled_quantity,
      status: i.prep_status,
    })),
  }));
}

// ── Printing ────────────────────────────────────────────────────────────────

type JobKind = 'kot' | 'kot_cancel' | 'bill' | 'receipt' | 'shift_report' | 'test';

/** One job per working printer of the station. `copy` above 1 prints DUPLICATE. */
export async function queueForStation(
  tx: Tx,
  stationId: string,
  kind: JobKind,
  entityId: string,
  lines: PrintLine[],
  copy?: number,
) {
  const printers = await tx
    .selectFrom('printers')
    .where('station_id', '=', stationId)
    .where('is_active', '=', true)
    .select(['id', 'restaurant_id', 'branch_id'])
    .execute();
  for (const printer of printers) await queueJob(tx, printer, kind, entityId, lines, copy);
  return printers.length;
}

export async function queueJob(
  tx: Tx,
  printer: { id: string; restaurant_id: string; branch_id: string },
  kind: JobKind,
  entityId: string,
  lines: PrintLine[],
  copy?: number,
) {
  await tx
    .insertInto('print_jobs')
    .values({
      restaurant_id: printer.restaurant_id,
      branch_id: printer.branch_id,
      printer_id: printer.id,
      kind,
      entity_id: entityId,
      copy_no:
        copy ??
        sql<number>`coalesce((select max(j.copy_no) + 1 from app.print_jobs j
          where j.printer_id = ${printer.id} and j.kind = ${kind} and j.entity_id = ${entityId}), 1)`,
      payload: JSON.stringify({ lines }),
    })
    .onConflict((c) => c.columns(['printer_id', 'kind', 'entity_id', 'copy_no']).doNothing())
    .execute();
}

const clock = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }).format(
    new Date(iso),
  );

/** What a cook reads on paper: the table first and large, notes as large as the dish. */
export function kotLines(ticket: KitchenTicket): PrintLine[] {
  const lines: PrintLine[] = [
    { text: ticket.station, center: true, bold: true },
    { text: ticket.table ? `Table ${ticket.table}` : 'No table', big: true, bold: true },
    { text: `Order ${ticket.order_no}`, right: `Ticket ${ticket.ticket_no}` },
    { text: ticket.taken_by ?? 'Guest order (QR)', right: clock(ticket.created_at) },
    { rule: true },
  ];
  for (const item of ticket.items) {
    if (!item.quantity) continue;
    lines.push({ text: `${item.quantity} x ${item.name}`, big: true, bold: true });
    const details = [item.size, ...item.options].filter(Boolean).join(', ');
    if (details) lines.push({ text: `    ${details}` });
    if (item.instructions) lines.push({ text: `>> ${item.instructions}`, big: true });
  }
  lines.push({ rule: true });
  return lines;
}

/** Sent when dishes of a ticket that may already be on paper are taken back. */
export function cancelLines(
  ticket: KitchenTicket,
  dishes: { name: string; quantity: number }[],
  reason: string,
): PrintLine[] {
  return [
    { text: 'CANCELLED', center: true, big: true, bold: true },
    { text: ticket.station, center: true },
    { text: ticket.table ? `Table ${ticket.table}` : 'No table', big: true, bold: true },
    { text: `Order ${ticket.order_no}`, right: `Ticket ${ticket.ticket_no}` },
    { rule: true },
    ...dishes.map((d) => ({ text: `${d.quantity} x ${d.name}`, big: true, bold: true })),
    { text: `Reason: ${reason}` },
    { rule: true },
  ];
}

/**
 * After dishes were taken back: their tickets show it, and where the ticket went to a
 * printer, a slip tells the cook to stop.
 */
export async function afterCancel(
  tx: Tx,
  lines: { ticket_id: string | null; item_name: string; take: number }[],
  reason: string,
) {
  await refreshTickets(
    tx,
    lines.map((l) => l.ticket_id),
  );
  const byTicket = Map.groupBy(
    lines.filter((l) => l.ticket_id),
    (l) => l.ticket_id ?? '',
  );
  for (const ticket of await loadTickets(tx, { ids: [...byTicket.keys()] })) {
    const printed = await tx
      .selectFrom('print_jobs')
      .where('kind', '=', 'kot')
      .where('entity_id', '=', ticket.id)
      .select('id')
      .executeTakeFirst();
    if (!printed) continue;
    const dishes = (byTicket.get(ticket.id) ?? []).map((l) => ({ name: l.item_name, quantity: l.take }));
    await queueForStation(
      tx,
      ticket.station_id,
      'kot_cancel',
      crypto.randomUUID(),
      cancelLines(ticket, dishes, reason),
      1,
    );
  }
}
