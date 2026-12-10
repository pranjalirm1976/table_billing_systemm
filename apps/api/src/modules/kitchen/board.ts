// The kitchen screen: tickets move forward, a mistaken tap can be taken back for a minute.
import {
  advanceBody,
  cannotMakeBody,
  idParams,
  type KitchenBoard,
  type KitchenTicket,
  kitchenQuery,
  kitchenSettingsBody,
  type PrepStatus,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Deps } from '../../http/context.ts';
import { AppError, found } from '../../http/errors.ts';
import { type StaffContext, staffRoute } from '../../http/routes.ts';
import { requireBranch } from '../../http/session.ts';
import { setAvailability } from '../menu/index.ts';
import { cancel, lockOrder } from '../orders/index.ts';
import { kotLines, loadTickets, queueForStation, refreshTickets, UNDO_SECONDS } from './tickets.ts';

const ORDER: PrepStatus[] = ['new', 'accepted', 'preparing', 'ready', 'served'];
const rank = (status: PrepStatus) => (status === 'cancelled' ? Number.POSITIVE_INFINITY : ORDER.indexOf(status));
const serveBody = z.object({ item_ids: z.array(z.uuid()).min(1).max(99).optional() });
type Undo = { to: PrepStatus; items: { id: string; from: PrepStatus }[] };

export function kitchenBoardRoutes(app: FastifyInstance, deps: Deps) {
  staffRoute(app, deps, {
    method: 'GET',
    url: '/kitchen/tickets',
    access: 'any_staff',
    query: kitchenQuery,
    handler: async ({ tx, auth, query }): Promise<KitchenBoard> => {
      requireBranch(auth, query.branch_id);
      const branch = await tx
        .selectFrom('branches')
        .where('id', '=', query.branch_id)
        .select('kitchen_one_tap')
        .executeTakeFirstOrThrow();
      return {
        one_tap: branch.kitchen_one_tap,
        tickets: await loadTickets(tx, { branchId: query.branch_id, stationId: query.station_id, live: true }),
      };
    },
  });

  // Cooking: started, then ready. One-tap kitchens go straight to ready.
  staffRoute(app, deps, {
    method: 'POST',
    url: '/kitchen/tickets/:id/advance',
    access: 'kitchen.update',
    feature: 'kitchen_display',
    params: idParams,
    body: advanceBody,
    handler: (ctx) => move(ctx, ctx.params.id, ctx.body.to, ctx.body.item_ids),
  });

  // Carried to the table: the waiter's step.
  staffRoute(app, deps, {
    method: 'POST',
    url: '/kitchen/tickets/:id/serve',
    access: 'orders.serve',
    params: idParams,
    body: serveBody,
    handler: (ctx) => move(ctx, ctx.params.id, 'served', ctx.body.item_ids),
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/kitchen/tickets/:id/undo',
    access: 'any_staff',
    feature: 'kitchen_display',
    params: idParams,
    handler: async ({ tx, auth, params, audit, emit }): Promise<KitchenTicket> => {
      const { ticket, items } = await lockTicket(tx, auth, params.id);
      const undo = ticket.undo as Undo | null;
      if (!undo || !ticket.can_undo) {
        throw new AppError(409, 'UNDO_EXPIRED', 'This was more than a minute ago and can no longer be taken back.');
      }
      const needed = undo.to === 'served' ? 'orders.serve' : 'kitchen.update';
      if (!auth.permissions.has(needed)) throw new AppError(403, 'FORBIDDEN', 'You may not change this.');
      // Only dishes still where that tap put them: one cancelled since stays cancelled.
      for (const step of undo.items) {
        if (items.find((i) => i.id === step.id)?.prep_status !== undo.to) continue;
        await tx.updateTable('order_items').set({ prep_status: step.from }).where('id', '=', step.id).execute();
      }
      await tx.updateTable('kitchen_tickets').set({ undo: null }).where('id', '=', params.id).execute();
      await refreshTickets(tx, [params.id]);
      await audit({
        action: 'ticket.undone',
        entity_type: 'kitchen_ticket',
        entity_id: params.id,
        branch_id: ticket.branch_id,
        after: { name: `Ticket ${ticket.ticket_no}`, taken_back: undo.to },
      });
      emit(ticket.branch_id, 'ticket.changed', params.id, ticket.visit_id);
      return await one(tx, params.id);
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/kitchen/tickets/:id/print',
    access: 'kitchen.update',
    feature: 'kitchen_display',
    params: idParams,
    handler: async ({ tx, auth, params, audit, emit }) => {
      const ticket = await one(tx, params.id);
      const row = await tx
        .selectFrom('kitchen_tickets')
        .where('id', '=', params.id)
        .select('branch_id')
        .executeTakeFirstOrThrow();
      requireBranch(auth, row.branch_id);
      const printers = await queueForStation(tx, ticket.station_id, 'kot', ticket.id, kotLines(ticket));
      if (!printers) throw new AppError(409, 'NO_PRINTER', `No printer is set up for ${ticket.station}.`);
      await audit({
        action: 'ticket.reprinted',
        entity_type: 'kitchen_ticket',
        entity_id: ticket.id,
        branch_id: row.branch_id,
        after: { name: `Ticket ${ticket.ticket_no}` },
      });
      emit(row.branch_id, 'printing.changed', ticket.id);
    },
  });

  // The cook cannot make it: the guest's bill loses it, the waiter hears, and if asked,
  // the dish is sold out for the rest of the day.
  staffRoute(app, deps, {
    method: 'POST',
    url: '/kitchen/order-items/:id/cannot-make',
    access: 'kitchen.update',
    feature: 'kitchen_display',
    params: idParams,
    body: cannotMakeBody,
    handler: async (ctx) => {
      const { tx, auth, params, body } = ctx;
      const row = await tx
        .selectFrom('order_items')
        .where('id', '=', params.id)
        .select(['order_id', 'menu_item_id'])
        .executeTakeFirst();
      const { order, visit } = await lockOrder(tx, auth, found(row, 'This dish').order_id);
      const item = await tx
        .selectFrom('order_items')
        .where('id', '=', params.id)
        .select(['id', 'item_name', 'quantity', 'cancelled_quantity', 'prep_status', 'ticket_id'])
        .forUpdate()
        .executeTakeFirstOrThrow();
      const left = item.quantity - item.cancelled_quantity;
      if (!left) throw new AppError(409, 'ALREADY_CANCELLED', 'Already cancelled.');
      await cancel(ctx, order, visit, [{ ...item, take: left }], 'The dish has run out', true);
      if (body.sold_out && row && auth.permissions.has('menu.availability')) {
        await setAvailability(ctx, order.branch_id, row.menu_item_id, 'sold_out_today');
      }
    },
  });

  staffRoute(app, deps, {
    method: 'PUT',
    url: '/branches/:id/kitchen',
    access: 'settings.manage',
    params: idParams,
    body: kitchenSettingsBody,
    handler: async ({ tx, auth, params, body, audit, emit }) => {
      requireBranch(auth, params.id);
      await tx.updateTable('branches').set({ kitchen_one_tap: body.one_tap }).where('id', '=', params.id).execute();
      await audit({
        action: 'settings.kitchen',
        entity_type: 'branch',
        entity_id: params.id,
        branch_id: params.id,
        after: { one_tap: body.one_tap },
      });
      emit(params.id, 'settings.changed', params.id);
    },
  });
}

/** Dishes first, then the ticket: the same order as taking dishes back. */
async function lockTicket(tx: StaffContext['tx'], auth: StaffContext['auth'], id: string) {
  const items = await tx
    .selectFrom('order_items')
    .where('ticket_id', '=', id)
    .orderBy('id')
    .select(['id', 'prep_status'])
    .forUpdate()
    .execute();
  const ticket = found(
    await tx
      .selectFrom('kitchen_tickets as k')
      .innerJoin('orders as o', 'o.id', 'k.order_id')
      .where('k.id', '=', id)
      .select([
        'k.branch_id',
        'k.ticket_no',
        'k.undo',
        'o.table_session_id as visit_id',
        sql<boolean>`coalesce((k.undo->>'at')::timestamptz > now() - make_interval(secs => ${UNDO_SECONDS}), false)`.as(
          'can_undo',
        ),
      ])
      .forUpdate('k')
      .executeTakeFirst(),
    'This ticket',
  );
  requireBranch(auth, ticket.branch_id);
  return { ticket, items };
}

async function move(
  { tx, auth, emit }: StaffContext,
  id: string,
  to: PrepStatus,
  itemIds?: string[],
): Promise<KitchenTicket> {
  const { ticket, items } = await lockTicket(tx, auth, id);
  const chosen = itemIds ? items.filter((i) => itemIds.includes(i.id)) : items;
  if (itemIds && chosen.length !== new Set(itemIds).size) {
    throw new AppError(404, 'NOT_FOUND', 'A dish is not on this ticket.');
  }
  // A dish already there, further on, or cancelled stays: a repeated tap changes nothing.
  const moving = chosen.filter((i) => rank(i.prep_status) < rank(to));
  if (moving.length) {
    await tx
      .updateTable('order_items')
      .set({ prep_status: to })
      .where(
        'id',
        'in',
        moving.map((i) => i.id),
      )
      .execute();
    const undo: Undo = { to, items: moving.map((i) => ({ id: i.id, from: i.prep_status })) };
    await tx
      .updateTable('kitchen_tickets')
      .set({ undo: sql`${JSON.stringify(undo)}::jsonb || jsonb_build_object('at', now())` })
      .where('id', '=', id)
      .execute();
    await refreshTickets(tx, [id]);
    emit(ticket.branch_id, 'ticket.changed', id, ticket.visit_id);
  }
  return one(tx, id);
}

async function one(tx: StaffContext['tx'], id: string) {
  return found((await loadTickets(tx, { ids: [id] }))[0], 'This ticket');
}
