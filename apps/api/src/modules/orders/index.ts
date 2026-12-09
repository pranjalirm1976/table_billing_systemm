import { approveBody, type Inbox, idParams, rejectBody, type ServiceKind, type StaffOrder } from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError, found } from '../../http/errors.ts';
import { staffRoute } from '../../http/routes.ts';
import { requireBranch, type StaffAuth } from '../../http/session.ts';
import { endVisit } from '../floor/index.ts';
import { forStaff, loadOrders } from './read.ts';

export { lockGuestTable, placeGuestOrder } from './place.ts';
export { forGuest, loadOrders } from './read.ts';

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
      const recent = await tx
        .selectFrom('orders as o')
        .innerJoin('branches as b', 'b.id', 'o.branch_id')
        .where('o.branch_id', '=', params.id)
        .where('o.status', '<>', 'pending_approval')
        .where('o.business_date', '=', sql<string>`app.business_date(now(), b.timezone, b.business_day_start)`)
        .orderBy('o.order_no', 'desc')
        .limit(50)
        .select('o.id')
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
      return {
        waiting: (await loadOrders(tx, idsOf(waiting))).map(forStaff),
        recent: (await loadOrders(tx, idsOf(recent))).map(forStaff),
        requests: requests.map((r) => ({ ...r, created_at: r.created_at.toISOString() })),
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

  // Names the orders that were on the screen, so one that arrived meanwhile is not accepted unseen.
  staffRoute(app, deps, {
    method: 'POST',
    url: '/orders/approve',
    access: 'orders.approve',
    body: approveBody,
    handler: async ({ tx, auth, body, emit }) => {
      const orders = await tx
        .selectFrom('orders')
        .where('id', 'in', body.order_ids)
        .orderBy('id') // always in this order, so two waiters never wait for each other
        .select(['id', 'branch_id', 'status', 'table_session_id'])
        .forUpdate()
        .execute();
      for (const id of body.order_ids) {
        requireBranch(
          auth,
          found(
            orders.find((o) => o.id === id),
            'This order',
          ).branch_id,
        );
      }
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
      const { visitId, order } = await lockOrder(tx, auth, params.id);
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
        await endVisit(tx, visitId, 'cancelled', auth.staffId);
        emit(order.branch_id, 'session.closed', visitId, visitId);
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
        .select(['branch_id', 'table_session_id', 'resolved_at'])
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
      emit(request.branch_id, 'service.resolved', params.id, request.table_session_id);
    },
  });
}

/** The visit first, then the order. Two rejections at one table must see each other. */
async function lockOrder(tx: Tx, auth: StaffAuth, id: string) {
  const row = await tx.selectFrom('orders').where('id', '=', id).select('table_session_id').executeTakeFirst();
  const visitId = found(row, 'This order').table_session_id;
  if (visitId) await tx.selectFrom('table_sessions').where('id', '=', visitId).select('id').forUpdate().execute();
  const order = await tx
    .selectFrom('orders')
    .where('id', '=', id)
    .select(['branch_id', 'status', 'order_no'])
    .forUpdate()
    .executeTakeFirstOrThrow();
  requireBranch(auth, order.branch_id);
  return { visitId, order };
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

async function alreadyDecided(tx: Tx, id: string) {
  const [order] = await loadOrders(tx, [id]);
  const verb = order?.status === 'confirmed' ? 'accepted' : order?.status;
  const who = order?.decided_by ?? 'The system';
  return new AppError(409, 'ORDER_DECIDED', `${who} already ${verb} order ${order?.order_no}.`);
}
