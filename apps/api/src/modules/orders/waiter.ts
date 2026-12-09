// Orders taken by staff, and taking dishes back. docs/architecture/05, sections 5.5 and 5.6.
import {
  type Approver,
  approversQuery,
  cancelItemBody,
  cancelOrderBody,
  idParams,
  type WaiterOrderResult,
  waiterOrderBody,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError, found } from '../../http/errors.ts';
import { approvers } from '../../http/pin.ts';
import { type StaffContext, staffRoute } from '../../http/routes.ts';
import { requireBranch, type StaffAuth } from '../../http/session.ts';
import { liveTablesOf, liveVisitAt, lockVisits, openVisit, requireLive } from '../floor/index.ts';
import { afterCancel, sendToKitchen } from '../kitchen/index.ts';
import { loadMenu } from '../menu/index.ts';
import { cartHash, insertOrder, priceCart } from './place.ts';

/**
 * An order without a visit may open one only while it is fresh. Older, it may join only
 * the party that was already there when it was taken: never the next one.
 */
const LATE_SECONDS = 600;
/** Until then a dish nobody has started on goes back without asking anyone. */
const FREE_CANCEL_MINUTES = 5;

export function waiterRoutes(app: FastifyInstance, deps: Deps) {
  staffRoute(app, deps, {
    method: 'POST',
    url: '/orders',
    access: 'orders.create',
    body: waiterOrderBody,
    status: 201,
    handler: async ({ tx, auth, body, emit }): Promise<WaiterOrderResult> => {
      // Sent again from a phone's queue after the first answer was lost.
      const first = await sentBefore(tx, auth, body.client_request_id);
      if (first) return first;
      const age = body.taken_seconds_ago;
      const takenAt = new Date(Date.now() - age * 1000);

      let target = body.session_id;
      let joining = false;
      let opened: string | null = null;
      for (;;) {
        const { visits, tables } = await lockVisits(tx, auth, target ? [target] : [], [body.table_id]);
        const again = await sentBefore(tx, auth, body.client_request_id);
        if (again) return again;
        if (!target) {
          const table = tables.get(body.table_id);
          if (!table || table.deleted) throw new AppError(404, 'NOT_FOUND', 'This table was not found.');
          const live = await liveVisitAt(tx, body.table_id);
          if (live) {
            target = live;
            joining = true;
            continue;
          }
          if (age >= LATE_SECONDS) throw tableChanged();
          const visit = await openVisit(tx, {
            restaurant_id: auth.restaurantId,
            branch_id: table.branch_id,
            table_id: body.table_id,
            opened_via: 'staff',
            opened_by_staff_id: auth.staffId,
            guest_count: body.guest_count,
          });
          target = opened = visit.id;
          break;
        }
        const visit = found(visits.get(target), 'This visit');
        if (visit.status === 'merged' && visit.merged_into_id) {
          target = visit.merged_into_id; // joined with another table meanwhile: the party is there now
          continue;
        }
        requireLive(visit);
        if (visit.status === 'billing') {
          throw new AppError(409, 'BILL_IN_PROGRESS', 'The bill for this table is being prepared.');
        }
        if (joining && visit.opened_at > takenAt && age >= LATE_SECONDS) throw tableChanged();
        if (!(await liveTablesOf(tx, target)).length) throw tableChanged();
        break;
      }

      const visit = await tx
        .selectFrom('table_sessions as s')
        .innerJoin('restaurants as r', 'r.id', 's.restaurant_id')
        .where('s.id', '=', target)
        .select(['s.branch_id', 'r.prices_include_tax'])
        .executeTakeFirstOrThrow();
      const lines = priceCart(body.items, await loadMenu(tx, visit.branch_id, deps.images.url), null);
      const order = await insertOrder(tx, lines, visit.prices_include_tax, {
        restaurant_id: auth.restaurantId,
        branch_id: visit.branch_id,
        table_session_id: target,
        source: 'waiter',
        status: 'confirmed',
        client_request_id: body.client_request_id,
        cart_hash: cartHash(body.items),
        created_by_staff_id: await takenBy(tx, auth, body.taken_by, age),
        device_id: auth.deviceId,
        decided_by_staff_id: auth.staffId,
        decided_at: sql<Date>`now()`,
        placed_at: sql<Date>`now() - make_interval(secs => ${age}::int)`,
      });
      await sendToKitchen(tx, [order.id]);
      if (opened) emit(visit.branch_id, 'session.opened', opened);
      emit(visit.branch_id, 'order.confirmed', order.id, target);
      return { order_id: order.id, order_no: order.order_no, session_id: target };
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/order-items/:id/cancel',
    access: 'orders.cancel_new',
    approval: 'orders.cancel_any',
    params: idParams,
    body: cancelItemBody,
    handler: async (ctx) => {
      const { tx, auth, params, body } = ctx;
      const row = await tx.selectFrom('order_items').where('id', '=', params.id).select('order_id').executeTakeFirst();
      const { order, visit } = await lockOrder(tx, auth, found(row, 'This dish').order_id);
      const item = await tx
        .selectFrom('order_items')
        .where('id', '=', params.id)
        .select(['id', 'item_name', 'quantity', 'cancelled_quantity', 'prep_status', 'ticket_id'])
        .forUpdate()
        .executeTakeFirstOrThrow();
      const left = item.quantity - item.cancelled_quantity;
      if (body.quantity > left) {
        throw new AppError(409, 'ALREADY_CANCELLED', left ? `Only ${left} left to cancel.` : 'Already cancelled.');
      }
      await cancel(ctx, order, visit, [{ ...item, take: body.quantity }], body.reason);
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/orders/:id/cancel',
    access: 'orders.cancel_new',
    approval: 'orders.cancel_any',
    params: idParams,
    body: cancelOrderBody,
    handler: async (ctx) => {
      const { tx, auth, params, body } = ctx;
      const { order, visit } = await lockOrder(tx, auth, params.id);
      const items = await tx
        .selectFrom('order_items')
        .where('order_id', '=', params.id)
        .where(sql<boolean>`quantity > cancelled_quantity`)
        .orderBy('id')
        .select(['id', 'item_name', 'quantity', 'cancelled_quantity', 'prep_status', 'ticket_id'])
        .forUpdate()
        .execute();
      await cancel(
        ctx,
        order,
        visit,
        items.map((item) => ({ ...item, take: item.quantity - item.cancelled_quantity })),
        body.reason,
      );
    },
  });

  staffRoute(app, deps, {
    method: 'GET',
    url: '/branches/:id/approvers',
    access: 'any_staff',
    params: idParams,
    query: approversQuery,
    handler: async ({ tx, auth, params, query }): Promise<{ approvers: Approver[] }> => {
      requireBranch(auth, params.id);
      return {
        approvers: await approvers(tx, params.id, query.permission)
          .orderBy('s.display_name')
          .select(['s.id', 's.display_name', 'r.name as role_name'])
          .execute(),
      };
    },
  });
}

type Line = {
  id: string;
  item_name: string;
  quantity: number;
  cancelled_quantity: number;
  prep_status: 'new' | 'accepted' | 'preparing' | 'ready' | 'served' | 'cancelled';
  ticket_id: string | null;
  take: number;
};
type LockedOrder = Awaited<ReturnType<typeof lockOrder>>;

/** `kitchen`: the cook says it cannot be made, which needs no manager. */
export async function cancel(
  { tx, auth, audit, emit, approverId }: StaffContext,
  order: LockedOrder['order'],
  visitId: string | null,
  lines: Line[],
  reason: string,
  kitchen = false,
) {
  if (order.status === 'pending_approval') {
    throw new AppError(409, 'NOT_ACCEPTED', 'This order has not been accepted. Reject it instead.');
  }
  if (order.status !== 'confirmed' || !lines.length) {
    throw new AppError(409, 'ALREADY_CANCELLED', `Order ${order.order_no} is already cancelled.`);
  }
  if (visitId) {
    const { visits } = await lockVisits(tx, auth, [visitId]);
    if (requireLive(visits.get(visitId)).status === 'billing') {
      throw new AppError(409, 'BILL_IN_PROGRESS', 'The bill for this table is being prepared.');
    }
  }
  const free = order.fresh && lines.every((line) => line.prep_status === 'new');
  if (!kitchen && !free && !approverId && !auth.permissions.has('orders.cancel_any')) {
    throw new AppError(403, 'APPROVAL_REQUIRED', 'A manager has to confirm this with their PIN.');
  }

  await tx
    .insertInto('order_item_cancellations')
    .values(
      lines.map((line) => ({
        restaurant_id: auth.restaurantId,
        order_item_id: line.id,
        quantity: line.take,
        prep_status_at_cancel: line.prep_status,
        reason,
        cancelled_by_staff_id: auth.staffId,
        approved_by_staff_id: approverId,
      })),
    )
    .execute();
  for (const line of lines) {
    const all = line.cancelled_quantity + line.take === line.quantity;
    await tx
      .updateTable('order_items')
      .set({
        cancelled_quantity: line.cancelled_quantity + line.take,
        ...(all ? { prep_status: 'cancelled' as const } : {}),
      })
      .where('id', '=', line.id)
      .execute();
  }
  await afterCancel(tx, lines, reason);
  const rest = await tx
    .selectFrom('order_items')
    .where('order_id', '=', order.id)
    .where(sql<boolean>`quantity > cancelled_quantity`)
    .select('id')
    .executeTakeFirst();
  if (!rest) {
    await tx
      .updateTable('orders')
      .set({ status: 'cancelled', status_reason: reason })
      .where('id', '=', order.id)
      .execute();
  }

  const what = lines.map((line) => `${line.take} × ${line.item_name}`).join(', ');
  await audit({
    action: rest ? 'dish.cancelled' : 'order.cancelled',
    entity_type: 'order',
    entity_id: order.id,
    branch_id: order.branch_id,
    after: { name: `Order ${order.order_no}`, dishes: what, ...(approverId ? { approved_by: approverId } : {}) },
    reason,
  });
  emit(order.branch_id, 'order.item_cancelled', order.id, visitId);
}

/** The visit first, then the order, like every other change at a table. */
export async function lockOrder(tx: Tx, auth: StaffAuth, id: string) {
  const { orders, visitIds } = await lockOrders(tx, auth, [id]);
  const order = found(orders[0], 'This order');
  return { order, visit: visitIds[0] ?? null };
}

/**
 * Locks the visits of these orders, then the orders. An order changes visit only when its
 * visit is joined with another, which needs that visit's lock: one re-read is enough,
 * but it may have to start over once.
 */
export async function lockOrders(tx: Tx, auth: StaffAuth, ids: string[]) {
  for (;;) {
    const seen = await tx.selectFrom('orders').where('id', 'in', ids).select('table_session_id').execute();
    const visitIds = [...new Set(seen.flatMap((o) => o.table_session_id ?? []))].sort();
    if (visitIds.length) await lockVisits(tx, auth, visitIds);
    const orders = await tx
      .selectFrom('orders')
      .where('id', 'in', ids)
      .orderBy('id')
      .select([
        'id',
        'branch_id',
        'status',
        'order_no',
        'table_session_id',
        sql<boolean>`coalesce(decided_at > now() - make_interval(mins => ${FREE_CANCEL_MINUTES}::int), false)`.as(
          'fresh',
        ),
      ])
      .forUpdate()
      .execute();
    for (const order of orders) requireBranch(auth, order.branch_id);
    if (orders.every((o) => !o.table_session_id || visitIds.includes(o.table_session_id))) {
      return { orders, visitIds };
    }
  }
}

async function sentBefore(tx: Tx, auth: StaffAuth, key: string): Promise<WaiterOrderResult | null> {
  const order = await tx
    .selectFrom('orders')
    .where('client_request_id', '=', key)
    .select(['id', 'order_no', 'branch_id', 'source', 'table_session_id'])
    .executeTakeFirst();
  if (!order) return null;
  requireBranch(auth, order.branch_id);
  if (order.source !== 'waiter' || !order.table_session_id) {
    throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This order key belongs to another order.');
  }
  return { order_id: order.id, order_no: order.order_no, session_id: order.table_session_id };
}

/**
 * The waiter who took it, if they were signed in on this device at that time. Otherwise the
 * person who sends it, so nobody can put an order in a colleague's name.
 */
async function takenBy(tx: Tx, auth: StaffAuth, staffId: string | null, age: number) {
  if (!staffId || staffId === auth.staffId || !auth.deviceId) return auth.staffId;
  const at = sql<Date>`now() - make_interval(secs => ${age}::int)`;
  const signedIn = await tx
    .selectFrom('staff_sessions')
    .where('staff_id', '=', staffId)
    .where('device_id', '=', auth.deviceId)
    .where('created_at', '<=', sql<Date>`${at} + interval '1 minute'`)
    .where(sql<Date>`coalesce(revoked_at, expires_at)`, '>=', sql<Date>`${at} - interval '1 minute'`)
    .select('id')
    .executeTakeFirst();
  return signedIn ? staffId : auth.staffId;
}

const tableChanged = () =>
  new AppError(
    409,
    'TABLE_CHANGED',
    'This table has changed since the order was taken. Check who sits there, then send it again.',
  );
