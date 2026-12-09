// Bills, payments and cash shifts. Money rules live in three places on purpose: the
// shared calculation (packages/domain), these routes, and the database's own guards.
import {
  type Bill,
  type BillPreview,
  billPreviewBody,
  cashMovementBody,
  closeSessionBody,
  closeShiftBody,
  idParams,
  issueBillsBody,
  openShiftBody,
  paymentBody,
  type SessionBills,
  voidBillBody,
} from '@pos/contracts';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError, found } from '../../http/errors.ts';
import { type StaffContext, staffRoute } from '../../http/routes.ts';
import { requireBranch, type StaffAuth } from '../../http/session.ts';
import { endVisit, lockVisits, requireLive } from '../floor/index.ts';
import { queueJob } from '../kitchen/index.ts';
import { openLines, type Seller, view } from './calc.ts';
import { checkDiscount, issue, plan, reopenIfUnbilled } from './issue.ts';
import { loadShifts, noShift, openShiftOf, outstanding } from './payments.ts';
import { billLines, loadBills } from './read.ts';

export { outstanding } from './payments.ts';

export function billingRoutes(app: FastifyInstance, deps: Deps) {
  staffRoute(app, deps, {
    method: 'POST',
    url: '/sessions/:id/bill-preview',
    access: 'bills.create',
    params: idParams,
    body: billPreviewBody,
    handler: async ({ tx, auth, params, body }): Promise<BillPreview> => {
      const visit = requireLive((await lockVisits(tx, auth, [params.id])).visits.get(params.id));
      const planned = await plan(tx, visit, body);
      const bills = planned.bills.map((b) => view(b.part, b.totals, planned.docType));
      return { bills, total_paise: bills.reduce((a, b) => a + b.total_paise, 0), unbilled: planned.unbilled };
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/sessions/:id/bills',
    access: 'bills.create',
    approval: 'bills.discount',
    params: idParams,
    body: issueBillsBody,
    handler: async ({ tx, auth, params, body, audit, emit, approverId }) => {
      const visit = requireLive((await lockVisits(tx, auth, [params.id])).visits.get(params.id));
      if ((await outstanding(tx, visit.id)).waiting) {
        throw new AppError(409, 'ORDERS_WAITING', 'Accept or reject the waiting orders first.');
      }
      const planned = await plan(tx, visit, body);
      const items = planned.bills.reduce((a, b) => a + b.totals.items_paise, 0);
      await checkDiscount(tx, auth, approverId, body.discount ?? null, items);
      const total = planned.bills.reduce((a, b) => a + b.totals.total_paise, 0);
      if (total !== body.expected_total_paise) {
        throw new AppError(409, 'TOTAL_CHANGED', 'The table changed since you looked. Check the new total.', {
          total_paise: total,
        });
      }
      const ids = await issue(tx, auth, visit, planned, body, { approverId });
      const bills = await loadBills(tx, { ids });
      for (const bill of bills) {
        await audit({
          action: 'bill.issued',
          entity_type: 'bill',
          entity_id: bill.id,
          after: {
            number: bill.doc_number,
            total_paise: bill.total_paise,
            ...(bill.discount_paise ? { discount_paise: bill.discount_paise, reason: bill.discount_reason } : {}),
            ...(approverId ? { approved_by: approverId } : {}),
          },
        });
        if (body.print) await printBill(tx, bill, planned.seller);
        emit(visit.branch_id, 'bill.issued', bill.id, visit.id);
      }
      return { bills };
    },
  });

  staffRoute(app, deps, {
    method: 'GET',
    url: '/sessions/:id/bills',
    access: 'any_staff',
    params: idParams,
    handler: async ({ tx, auth, params }): Promise<SessionBills> => {
      const visit = found(
        await tx.selectFrom('table_sessions').where('id', '=', params.id).select('branch_id').executeTakeFirst(),
        'This visit',
      );
      requireBranch(auth, visit.branch_id);
      const lines = await openLines(tx, params.id);
      const open = lines.filter((l) => l.open > 0);
      return {
        bills: await loadBills(tx, { visitId: params.id }),
        unbilled_items: open.reduce((a, l) => a + l.open, 0),
        unbilled_paise: open.reduce((a, l) => a + l.open * l.unit_price_paise, 0),
      };
    },
  });

  staffRoute(app, deps, {
    method: 'GET',
    url: '/bills/:id',
    access: 'any_staff',
    params: idParams,
    handler: async ({ tx, auth, params }) => ({ bill: await billFor(tx, auth, params.id) }),
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/bills/:id/void',
    access: 'bills.void',
    params: idParams,
    body: voidBillBody,
    handler: async ({ tx, auth, params, body, audit, emit }) => {
      const { bill, visit } = await lockBill(tx, auth, params.id);
      if (bill.status !== 'issued') throw new AppError(409, 'BILL_IS_VOID', 'This bill was voided already.');
      if (bill.paid_paise > 0) {
        throw new AppError(
          409,
          'PAID_BILL_NEEDS_CREDIT_NOTE',
          'This bill has payments. Refund them with a credit note instead.',
        );
      }
      await tx
        .updateTable('bills')
        .set({
          status: 'void',
          void_reason: body.reason,
          voided_at: sql<Date>`now()`,
          voided_by_staff_id: auth.staffId,
        })
        .where('id', '=', bill.id)
        .execute();
      await audit({
        action: 'bill.voided',
        entity_type: 'bill',
        entity_id: bill.id,
        before: { number: bill.doc_number, total_paise: bill.total_paise },
        after: { reason: body.reason },
      });
      let reissued: Bill | null = null;
      if (visit) {
        await reopenIfUnbilled(tx, visit.id);
        if (body.reissue) {
          const live = requireLive(visit);
          const discount = await tx
            .selectFrom('bill_discounts')
            .where('bill_id', '=', bill.id)
            .select(['kind', 'value', 'reason'])
            .executeTakeFirst();
          const request = {
            parts: [{ items: bill.items.map((i) => ({ order_item_id: i.order_item_id, quantity: i.quantity })) }],
            discount: discount
              ? { kind: discount.kind as 'percent' | 'fixed', value: Number(discount.value), reason: discount.reason }
              : null,
            buyer: bill.buyer_name ? { name: bill.buyer_name, gstin: bill.buyer_gstin } : null,
          };
          const planned = await plan(tx, live, request);
          const [id] = await issue(tx, auth, live, planned, request, { replaces: bill.id });
          reissued = (await loadBills(tx, { ids: [id ?? ''] }))[0] ?? null;
          if (reissued) {
            await audit({
              action: 'bill.issued',
              entity_type: 'bill',
              entity_id: reissued.id,
              after: { number: reissued.doc_number, total_paise: reissued.total_paise, replaces: bill.doc_number },
            });
            await printBill(tx, reissued, planned.seller);
            emit(live.branch_id, 'bill.issued', reissued.id, live.id);
          }
        }
        emit(visit.branch_id, 'bill.voided', bill.id, visit.id);
      }
      return { bill: (await loadBills(tx, { ids: [bill.id] }))[0], reissued };
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/bills/:id/print',
    access: 'bills.create',
    params: idParams,
    handler: async ({ tx, auth, params, audit, emit }) => {
      const bill = await billFor(tx, auth, params.id);
      const row = await tx
        .selectFrom('bills')
        .where('id', '=', bill.id)
        .select(['branch_id', 'seller_snapshot'])
        .executeTakeFirstOrThrow();
      if (!(await printBill(tx, bill, row.seller_snapshot as Seller))) {
        throw new AppError(409, 'NO_PRINTER', 'There is no printer for bills. Add one under Settings, Printers.');
      }
      await audit({
        action: 'bill.printed',
        entity_type: 'bill',
        entity_id: bill.id,
        after: { number: bill.doc_number },
      });
      emit(row.branch_id, 'printing.changed', bill.id);
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/bills/:id/payments',
    access: 'payments.record',
    params: idParams,
    body: paymentBody,
    handler: async ({ tx, auth, params, body, audit, emit }) => {
      const { bill, visit, branchId } = await lockBill(tx, auth, params.id);
      if (bill.status !== 'issued') throw new AppError(409, 'BILL_NOT_PAYABLE', 'This bill was voided.');
      if (body.amount_paise > bill.due_paise) {
        throw new AppError(409, 'BILL_OVERPAID', `Only ${rupees(bill.due_paise)} is still due on this bill.`, {
          due_paise: bill.due_paise,
        });
      }
      const shift = await openShiftOf(tx, auth);
      if (body.method === 'cash' && (!shift || shift.branch_id !== branchId)) throw noShift();
      await tx
        .insertInto('payments')
        .values({
          id: body.id,
          restaurant_id: auth.restaurantId,
          branch_id: branchId,
          bill_id: bill.id,
          method: body.method,
          status: 'succeeded',
          verification: 'staff',
          amount_paise: body.amount_paise,
          tip_paise: body.tip_paise,
          cash_tendered_paise: body.method === 'cash' ? (body.cash_tendered_paise ?? null) : null,
          reference: body.reference ?? null,
          shift_id: shift?.branch_id === branchId ? shift.id : null,
          recorded_by_staff_id: auth.staffId,
          idempotency_key: body.id,
          business_date: sql<string>`(select app.business_date(now(), b.timezone, b.business_day_start)
            from app.branches b where b.id = ${branchId})`,
          succeeded_at: sql<Date>`now()`,
        })
        .execute();
      await audit({
        action: 'payment.recorded',
        entity_type: 'bill',
        entity_id: bill.id,
        after: {
          number: bill.doc_number,
          method: body.method,
          amount_paise: body.amount_paise,
          tip_paise: body.tip_paise,
        },
      });
      emit(branchId, 'payment.recorded', bill.id, visit?.id ?? null);
      const closed = visit ? await closeIfSettled({ tx, auth, emit }, visit) : false;
      return {
        bill: (await loadBills(tx, { ids: [bill.id] }))[0],
        change_paise: body.method === 'cash' ? (body.cash_tendered_paise ?? 0) - body.amount_paise - body.tip_paise : 0,
        closed,
      };
    },
  });

  // A table closes by itself once it is paid. Closing it before that is a leak with a name.
  staffRoute(app, deps, {
    method: 'POST',
    url: '/sessions/:id/close',
    access: 'tables.operate',
    params: idParams,
    body: closeSessionBody,
    handler: async ({ tx, auth, params, body, audit, emit }) => {
      const visit = requireLive((await lockVisits(tx, auth, [params.id])).visits.get(params.id));
      const left = await outstanding(tx, visit.id);
      if (left.waiting) throw new AppError(409, 'ORDERS_WAITING', 'Accept or reject the waiting orders first.');
      const unpaid = left.unbilledItems > 0 || left.duePaise > 0;
      if (unpaid) {
        if (!body.unpaid_reason) {
          throw new AppError(409, 'NOT_PAID', 'This table has not paid yet. Bill it and take the payment first.', {
            unbilled_items: left.unbilledItems,
            due_paise: left.duePaise,
          });
        }
        if (!auth.permissions.has('bills.void')) {
          throw new AppError(403, 'FORBIDDEN', 'Only a manager can close a table that has not paid.');
        }
        await audit({
          action: 'session.closed_unpaid',
          entity_type: 'table_session',
          entity_id: visit.id,
          after: { reason: body.unpaid_reason, unbilled_items: left.unbilledItems, due_paise: left.duePaise },
        });
      }
      const served = await tx
        .selectFrom('orders')
        .where('table_session_id', '=', visit.id)
        .where('status', '=', 'confirmed')
        .select('id')
        .executeTakeFirst();
      // Nothing was served: reports should not count it as a visit.
      const calls = await endVisit(tx, visit.id, served ? 'closed' : 'cancelled', auth.staffId);
      emit(visit.branch_id, 'session.closed', visit.id, visit.id);
      for (const call of calls) emit(visit.branch_id, 'service.resolved', call.id, call.visitId);
    },
  });

  // ── Cash shifts ───────────────────────────────────────────────────────────

  staffRoute(app, deps, {
    method: 'GET',
    url: '/shifts/current',
    access: 'any_staff',
    handler: async ({ tx, auth }) => ({
      shift: auth.deviceId ? ((await loadShifts(tx, { deviceId: auth.deviceId, open: true }))[0] ?? null) : null,
    }),
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/shifts',
    access: 'shifts.operate',
    body: openShiftBody,
    handler: async ({ tx, auth, body, audit, emit }) => {
      if (!auth.deviceId) {
        throw new AppError(409, 'NEEDS_DEVICE', 'A cash drawer belongs to a till. Open the shift on the till.');
      }
      if (await openShiftOf(tx, auth)) throw new AppError(409, 'SHIFT_OPEN', 'A shift is already open on this till.');
      const device = await tx
        .selectFrom('devices')
        .where('id', '=', auth.deviceId)
        .select('branch_id')
        .executeTakeFirstOrThrow();
      const { id } = await tx
        .insertInto('cash_shifts')
        .values({
          restaurant_id: auth.restaurantId,
          branch_id: device.branch_id,
          device_id: auth.deviceId,
          opened_by_staff_id: auth.staffId,
          opening_float_paise: body.opening_float_paise,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await audit({ action: 'shift.opened', entity_type: 'cash_shift', entity_id: id, after: body });
      emit(device.branch_id, 'shift.changed', id);
      return { shift: (await loadShifts(tx, { ids: [id] }))[0] };
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/shifts/:id/movements',
    access: 'shifts.operate',
    params: idParams,
    body: cashMovementBody,
    handler: async ({ tx, auth, params, body, audit, emit }) => {
      const shift = await lockShift(tx, auth, params.id);
      await tx
        .insertInto('cash_movements')
        .values({ restaurant_id: auth.restaurantId, shift_id: shift.id, staff_id: auth.staffId, ...body })
        .execute();
      await audit({ action: 'shift.cash_moved', entity_type: 'cash_shift', entity_id: shift.id, after: body });
      emit(shift.branch_id, 'shift.changed', shift.id);
      return { shift: (await loadShifts(tx, { ids: [shift.id] }))[0] };
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/shifts/:id/close',
    access: 'shifts.operate',
    params: idParams,
    body: closeShiftBody,
    handler: async ({ tx, auth, params, body, audit, emit }) => {
      const shift = await lockShift(tx, auth, params.id);
      const [before] = await loadShifts(tx, { ids: [shift.id] });
      const expected = before?.expected_cash_paise ?? 0;
      await tx
        .updateTable('cash_shifts')
        .set({
          closed_at: sql<Date>`now()`,
          closed_by_staff_id: auth.staffId,
          expected_cash_paise: expected,
          counted_cash_paise: body.counted_cash_paise,
          closing_note: body.note ?? null,
        })
        .where('id', '=', shift.id)
        .execute();
      // A difference is not an accusation, but it always has a name next to it.
      await audit({
        action: 'shift.closed',
        entity_type: 'cash_shift',
        entity_id: shift.id,
        after: {
          expected_paise: expected,
          counted_paise: body.counted_cash_paise,
          difference_paise: body.counted_cash_paise - expected,
        },
      });
      emit(shift.branch_id, 'shift.changed', shift.id);
      return { shift: (await loadShifts(tx, { ids: [shift.id] }))[0] };
    },
  });

  staffRoute(app, deps, {
    method: 'GET',
    url: '/branches/:id/shifts',
    access: 'reports.view',
    params: idParams,
    handler: async ({ tx, auth, params }) => {
      requireBranch(auth, params.id);
      const ids = await tx.selectFrom('cash_shifts').where('branch_id', '=', params.id).select('id').execute();
      return { shifts: ids.length ? await loadShifts(tx, { ids: ids.map((r) => r.id) }) : [] };
    },
  });
}

const rupees = (paise: number) =>
  `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0 })}`;

async function billFor(tx: Tx, auth: StaffAuth, id: string) {
  const row = found(
    await tx
      .selectFrom('bills')
      .where('id', '=', id)
      .where('status', '<>', 'draft')
      .select('branch_id')
      .executeTakeFirst(),
    'This bill',
  );
  requireBranch(auth, row.branch_id);
  return found((await loadBills(tx, { ids: [id] }))[0], 'This bill');
}

/** Locks the bill's visit and then the bill, in the order every transaction uses. */
async function lockBill(tx: Tx, auth: StaffAuth, id: string) {
  const row = found(
    await tx
      .selectFrom('bills')
      .where('id', '=', id)
      .where('status', '<>', 'draft')
      .select(['branch_id', 'table_session_id'])
      .executeTakeFirst(),
    'This bill',
  );
  requireBranch(auth, row.branch_id);
  const visit = row.table_session_id
    ? ((await lockVisits(tx, auth, [row.table_session_id])).visits.get(row.table_session_id) ?? null)
    : null;
  await tx.selectFrom('bills').where('id', '=', id).select('id').forUpdate().execute();
  const bill = found((await loadBills(tx, { ids: [id] }))[0], 'This bill');
  return { bill, visit, branchId: row.branch_id };
}

async function lockShift(tx: Tx, auth: StaffAuth, id: string) {
  const shift = found(
    await tx
      .selectFrom('cash_shifts')
      .where('id', '=', id)
      .select(['id', 'branch_id', 'device_id', 'closed_at'])
      .forUpdate()
      .executeTakeFirst(),
    'This shift',
  );
  requireBranch(auth, shift.branch_id);
  // Only the till's own drawer, unless a manager settles it from elsewhere.
  if (shift.device_id !== auth.deviceId && !auth.permissions.has('settings.manage')) {
    throw new AppError(403, 'FORBIDDEN', 'Close this shift on its own till.');
  }
  if (shift.closed_at) throw new AppError(409, 'SHIFT_CLOSED', 'This shift is closed already.');
  return shift;
}

/** Everything billed and paid: the party has gone, the table is free. The visit must be locked. */
async function closeIfSettled(
  { tx, auth, emit }: Pick<StaffContext, 'tx' | 'auth' | 'emit'>,
  visit: { id: string; branch_id: string; status: string },
) {
  if (visit.status !== 'open' && visit.status !== 'billing') return false;
  const left = await outstanding(tx, visit.id);
  if (left.unbilledItems > 0 || left.duePaise > 0 || left.waiting > 0) return false;
  const calls = await endVisit(tx, visit.id, 'closed', auth.staffId);
  emit(visit.branch_id, 'session.closed', visit.id, visit.id);
  for (const call of calls) emit(visit.branch_id, 'service.resolved', call.id, call.visitId);
  return true;
}

/** Sends a bill to every bill printer of its branch. False when there is none. */
async function printBill(tx: Tx, bill: Bill, seller: Seller) {
  const printers = await tx
    .selectFrom('printers as p')
    .innerJoin('bills as b', 'b.branch_id', 'p.branch_id')
    .where('b.id', '=', bill.id)
    .where('p.station_id', 'is', null)
    .where('p.is_active', '=', true)
    .select(['p.id', 'p.restaurant_id', 'p.branch_id'])
    .execute();
  const lines = billLines(bill, seller, new Date(bill.issued_at));
  for (const printer of printers) await queueJob(tx, printer, 'bill', bill.id, lines);
  return printers.length > 0;
}
