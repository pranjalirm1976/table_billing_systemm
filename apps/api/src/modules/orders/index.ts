import {
  approveBody,
  type Inbox,
  idParams,
  type OrderHistory,
  orderHistoryQuery,
  rejectBody,
  type ServiceKind,
  type StaffOrder,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError, found } from '../../http/errors.ts';
import { staffRoute } from '../../http/routes.ts';
import { requireBranch, requirePermission } from '../../http/session.ts';
import { callerRoutes, endVisit } from '../floor/index.ts';
import { loadTickets, sendToKitchen } from '../kitchen/index.ts';
import { forStaff, loadOrders } from './read.ts';
import { lockOrder, lockOrders, waiterRoutes } from './waiter.ts';

export { lockGuestTable, placeGuestOrder } from './place.ts';
export { forGuest, loadOrders, tablesOf } from './read.ts';
export { cancel, lockOrder } from './waiter.ts';

const idsOf = (rows: { id: string }[]) => rows.map((row) => row.id);

export function orderRoutes(app: FastifyInstance, deps: Deps) {
  staffRoute(app, deps, {
    method: 'GET',
    url: '/branches/:id/orders',
    access: 'any_staff',
    params: idParams,
    handler: async ({ tx, auth, params }): Promise<Inbox> => {
      requireBranch(auth, params.id);
      const waiting = await tx
        .selectFrom('orders')
        .where('branch_id', '=', params.id)
        .where('status', '=', 'pending_approval')
        .orderBy('placed_at')
        .select('id')
        .execute();
      const requests = await tx
        .selectFrom('service_requests as r')
        .innerJoin('dining_tables as t', 't.id', 'r.table_id')
        .where('r.branch_id', '=', params.id)
        .where('r.resolved_at', 'is', null)
        .orderBy('r.created_at')
        .select(['r.id', 'r.kind', 't.label as table', 'r.created_at'])
        .$narrowType<{ kind: ServiceKind }>()
        .execute();
      const ready = await loadTickets(tx, { branchId: params.id, ready: true });
      return {
        waiting: (await loadOrders(tx, idsOf(waiting))).map(forStaff),
        requests: requests.map((r) => ({ ...r, created_at: r.created_at.toISOString() })),
        ready: ready.map((t) => ({
          id: t.id,
          ticket_no: t.ticket_no,
          table: t.table,
          station: t.station,
          ready_at: t.ready_at ?? t.created_at,
          items: t.items.filter((i) => i.quantity > 0).map((i) => ({ name: i.name, quantity: i.quantity })),
        })),
      };
    },
  });

  staffRoute(app, deps, {
    method: 'GET',
    url: '/sessions/:id',
    access: 'any_staff',
    params: idParams,
    handler: async ({ tx, auth, params }): Promise<{ orders: StaffOrder[] }> => {
      const visit = await tx
        .selectFrom('table_sessions')
        .where('id', '=', params.id)
        .select('branch_id')
        .executeTakeFirst();
      requireBranch(auth, found(visit, 'This visit').branch_id);
      const orders = await tx
        .selectFrom('orders')
        .where('table_session_id', '=', params.id)
        .orderBy('placed_at')
        .orderBy('order_no')
        .select('id')
        .execute();
      return { orders: (await loadOrders(tx, idsOf(orders))).map(forStaff) };
    },
  });

  staffRoute(app, deps, {
    method: 'GET',
    url: '/branches/:id/orders/history',
    access: 'any_staff',
    params: idParams,
    query: orderHistoryQuery,
    handler: async ({ tx, auth, params, query }): Promise<OrderHistory> => {
      requireBranch(auth, params.id);
      const today = await todayOf(tx, params.id);
      const date = query.date ?? today;
      // Everyone needs today's orders during service. Earlier days are reports.
      if (date !== today) requirePermission(auth, 'reports.view');
      const page = 30;
      const rows = await tx
        .selectFrom('orders')
        .where('branch_id', '=', params.id)
        .where('business_date', '=', date)
        .where('status', '<>', 'pending_approval')
        .$if(query.before !== undefined, (q) => q.where('order_no', '<', query.before ?? 0))
        .orderBy('order_no', 'desc')
        .limit(page + 1)
        .select(['id', 'order_no'])
        .execute();
      const shown = rows.slice(0, page);
      return {
        date,
        orders: (await loadOrders(tx, idsOf(shown))).map(forStaff),
        next: rows.length > page ? (shown.at(-1)?.order_no ?? null) : null,
      };
    },
  });

  // What a waiter looks for first: the dishes this restaurant actually sells most.
  staffRoute(app, deps, {
    method: 'GET',
    url: '/branches/:id/popular-dishes',
    access: 'any_staff',
    params: idParams,
    handler: async ({ tx, auth, params }) => {
      requireBranch(auth, params.id);
      const { rows } = await sql<{ id: string }>`
        select i.menu_item_id as id from app.orders o
        join app.order_items i on i.order_id = o.id
        where o.branch_id = ${params.id} and o.status = 'confirmed'
          and o.business_date > ${await todayOf(tx, params.id)}::date - 14
        group by i.menu_item_id
        order by sum(i.quantity - i.cancelled_quantity) desc, i.menu_item_id
        limit 12`.execute(tx);
      return { dish_ids: rows.map((row) => row.id) };
    },
  });

  waiterRoutes(app, deps);

  // Names the orders that were on the screen, so one that arrived meanwhile is not accepted unseen.
  staffRoute(app, deps, {
    method: 'POST',
    url: '/orders/approve',
    access: 'orders.approve',
    body: approveBody,
    handler: async ({ tx, auth, body, emit }) => {
      const { orders } = await lockOrders(tx, auth, body.order_ids);
      for (const id of body.order_ids)
        found(
          orders.find((o) => o.id === id),
          'This order',
        );
      const refused = orders.find((o) => o.status === 'rejected' || o.status === 'cancelled');
      if (refused) throw await alreadyDecided(tx, refused.id);
      // Accepted by a colleague a second ago is what this person wanted too.
      const waiting = orders.filter((o) => o.status === 'pending_approval');
      if (!waiting.length) return;
      await tx
        .updateTable('orders')
        .set({ status: 'confirmed', decided_by_staff_id: auth.staffId, decided_at: sql<Date>`now()` })
        .where('id', 'in', idsOf(waiting))
        .execute();
      await sendToKitchen(tx, idsOf(waiting));
      // The party is real: a reservation or cleaning mark on its table is over.
      const visits = waiting.flatMap((o) => o.table_session_id ?? []);
      await tx
        .updateTable('dining_tables')
        .set({ manual_status: 'none' })
        .where('manual_status', '<>', 'none')
        .where('id', 'in', (eb) =>
          eb
            .selectFrom('table_session_tables')
            .where('released_at', 'is', null)
            .where('session_id', 'in', visits)
            .select('table_id'),
        )
        .execute();
      for (const order of waiting) emit(order.branch_id, 'order.confirmed', order.id, order.table_session_id);
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/orders/:id/reject',
    access: 'orders.approve',
    params: idParams,
    body: rejectBody,
    handler: async ({ tx, auth, params, body, audit, emit }) => {
      const { visit: visitId, order } = await lockOrder(tx, auth, params.id);
      if (order.status !== 'pending_approval') throw await alreadyDecided(tx, params.id);
      await tx
        .updateTable('orders')
        .set({
          status: 'rejected',
          status_reason: body.reason,
          decided_by_staff_id: auth.staffId,
          decided_at: sql<Date>`now()`,
        })
        .where('id', '=', params.id)
        .execute();
      await audit({
        action: 'order.rejected',
        entity_type: 'order',
        entity_id: params.id,
        branch_id: order.branch_id,
        after: { name: `Order ${order.order_no}` },
        reason: body.reason,
      });
      emit(order.branch_id, 'order.rejected', params.id, visitId);
      if (visitId && (await isEmptyQrVisit(tx, visitId))) {
        const calls = await endVisit(tx, visitId, 'cancelled', auth.staffId);
        emit(order.branch_id, 'session.closed', visitId, visitId);
        for (const call of calls) emit(order.branch_id, 'service.resolved', call.id, call.visitId);
      }
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/service-requests/:id/resolve',
    access: 'tables.operate',
    params: idParams,
    handler: async ({ tx, auth, params, emit }) => {
      const row = await tx
        .selectFrom('service_requests')
        .where('id', '=', params.id)
        .select(['branch_id', 'table_session_id', 'guest_session_id', 'resolved_at'])
        .forUpdate()
        .executeTakeFirst();
      const request = found(row, 'This request');
      requireBranch(auth, request.branch_id);
      if (request.resolved_at) return;
      await tx
        .updateTable('service_requests')
        .set({ resolved_at: sql<Date>`now()`, resolved_by_staff_id: auth.staffId })
        .where('id', '=', params.id)
        .execute();
      const [call] = await callerRoutes(tx, [{ id: params.id, ...request }]);
      emit(request.branch_id, 'service.resolved', params.id, call?.visitId ?? null);
    },
  });
}

/** Opened by a scan, and every order was refused: most likely nobody sits there. */
async function isEmptyQrVisit(tx: Tx, visitId: string) {
  const { rows } = await sql`
    select 1 from app.table_sessions s
    where s.id = ${visitId} and s.status = 'open' and s.opened_via = 'qr'
      and not exists (select 1 from app.orders o
        where o.table_session_id = s.id and o.status in ('pending_approval', 'confirmed'))`.execute(tx);
  return rows.length > 0;
}

async function todayOf(tx: Tx, branchId: string) {
  const row = await tx
    .selectFrom('branches')
    .where('id', '=', branchId)
    .select(sql<string>`app.business_date(now(), timezone, business_day_start)`.as('today'))
    .executeTakeFirstOrThrow();
  return row.today;
}

async function alreadyDecided(tx: Tx, id: string) {
  const [order] = await loadOrders(tx, [id]);
  const verb = order?.status === 'confirmed' ? 'accepted' : order?.status;
  const who = order?.decided_by ?? 'The system';
  return new AppError(409, 'ORDER_DECIDED', `${who} already ${verb} order ${order?.order_no}.`);
}
