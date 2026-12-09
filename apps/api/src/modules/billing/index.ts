// Bills, payments and cash shifts. Money rules live in three places on purpose: the
// shared calculation (packages/domain), these routes, and the database's own guards.

import { randomUUID } from 'node:crypto';
import {
  type Bill,
  type BillPreview,
  type BillShare,
  billPreviewBody,
  billsQuery,
  cashMovementBody,
  closeSessionBody,
  closeShiftBody,
  creditNoteBody,
  creditPreviewBody,
  idParams,
  issueBillsBody,
  openShiftBody,
  type PrintLine,
  paymentBody,
  qrParams,
  type Receipt,
  refundBody,
  type SessionBills,
  shareBillBody,
  voidBillBody,
} from '@pos/contracts';
import { type CreditableItem, type CreditableTax, CreditProblem, creditNote } from '@pos/domain';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import { withResolvedTenant } from '../../db/index.ts';
import type { Deps } from '../../http/context.ts';
import { AppError, found } from '../../http/errors.ts';
import { publicRoute, type StaffContext, staffRoute } from '../../http/routes.ts';
import { requireBranch, type StaffAuth } from '../../http/session.ts';
import { endVisit, lockVisits, requireLive } from '../floor/index.ts';
import { queueJob } from '../kitchen/index.ts';
import { financialYear, openLines, type Seller, sellerOf, view } from './calc.ts';
import { checkDiscount, issue, plan, reopenIfUnbilled, takeNumber } from './issue.ts';
import { loadShifts, noShift, openShiftOf, outstanding } from './payments.ts';
import { receiptPdf } from './pdf.ts';
import { billLines, creditNoteLines, loadBills, type StoredCreditTax } from './read.ts';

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

  // Find a bill to print again or give money back: a day's bills, or one by its number.
  staffRoute(app, deps, {
    method: 'GET',
    url: '/bills',
    access: 'bills.create',
    query: billsQuery,
    handler: async ({ tx, auth, query }) => {
      requireBranch(auth, query.branch_id);
      let find = tx
        .selectFrom('bills')
        .where('branch_id', '=', query.branch_id)
        .where('status', '<>', 'draft')
        .orderBy('issued_at', 'desc')
        .limit(300)
        .select('id');
      if (query.number) {
        // The full number, or only its last digits as people read them out: "bill 42".
        const digits = /^\d+$/.test(query.number) ? query.number.padStart(6, '0') : null;
        find = find.where((eb) =>
          digits ? eb('doc_number', 'like', `%/${digits}`) : eb('doc_number', '=', query.number ?? ''),
        );
      } else {
        find = find.where(
          'business_date',
          '=',
          query.date ??
            sql<string>`(select app.business_date(now(), b.timezone, b.business_day_start)
              from app.branches b where b.id = ${query.branch_id})`,
        );
      }
      const ids = (await find.execute()).map((r) => r.id);
      return { bills: (await loadBills(tx, { ids })).reverse() };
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

  // ── The guest's copy: a link, a PDF, a WhatsApp message ─────────────────────
  // The link is the receipt. Anyone holding it can read that one bill and nothing else;
  // it stops working when the bill is voided.

  staffRoute(app, deps, {
    method: 'POST',
    url: '/bills/:id/share',
    access: 'bills.create',
    params: idParams,
    body: shareBillBody,
    handler: async ({ tx, auth, params, body }): Promise<BillShare> => {
      const bill = await billFor(tx, auth, params.id);
      if (bill.status !== 'issued') throw new AppError(409, 'BILL_IS_VOID', 'This bill was voided.');
      const row = await tx
        .selectFrom('bills')
        .where('id', '=', bill.id)
        .select(['public_token', 'seller_snapshot'])
        .executeTakeFirstOrThrow();
      const url = `${deps.config.GUEST_URL}/r/${row.public_token}`;
      const seller = row.seller_snapshot as Seller;
      const text = [
        seller.restaurant,
        `Bill ${bill.doc_number}, ${rupees(bill.total_paise)}`,
        `Your receipt: ${url}`,
        'Thank you for visiting.',
      ].join('\n');
      const phone = body.phone ? `91${body.phone.slice(-10)}` : '';
      return {
        url,
        pdf_url: `${url.replace('/r/', '/v1/public/receipts/')}/pdf`,
        whatsapp_text: text,
        whatsapp_url: `https://wa.me/${phone}?text=${encodeURIComponent(text)}`,
      };
    },
  });

  staffRoute(app, deps, {
    method: 'GET',
    url: '/bills/:id/pdf',
    access: 'bills.create',
    params: idParams,
    handler: async ({ tx, auth, params, reply }) => {
      const bill = await billFor(tx, auth, params.id);
      const receipt = await receiptOf(tx, bill.id, '');
      reply.type('application/pdf').header('Content-Disposition', `inline; filename="${fileName(bill.doc_number)}"`);
      return receiptPdf(receipt.lines);
    },
  });

  const readReceipt = (token: string) =>
    withResolvedTenant(
      deps.db,
      async (tx) =>
        (await sql<{ bill_id: string; restaurant_id: string }>`select * from app.resolve_receipt(${token})`.execute(tx))
          .rows[0],
      (tx, found) => receiptOf(tx, found.bill_id, `/v1/public/receipts/${token}/pdf`),
    );
  const gone = () => new AppError(404, 'RECEIPT_NOT_FOUND', 'This receipt does not exist, or the bill was replaced.');

  publicRoute(app, {
    method: 'GET',
    url: '/public/receipts/:token',
    access: 'public',
    limit: { max: 30 },
    params: qrParams,
    handler: async ({ params, reply }): Promise<Receipt> => {
      const receipt = await readReceipt(params.token);
      if (!receipt) throw gone();
      reply.header('Cache-Control', 'private, no-cache');
      return receipt;
    },
  });

  publicRoute(app, {
    method: 'GET',
    url: '/public/receipts/:token/pdf',
    access: 'public',
    limit: { max: 30 },
    params: qrParams,
    handler: async ({ params, reply }) => {
      const receipt = await readReceipt(params.token);
      if (!receipt) throw gone();
      reply
        .type('application/pdf')
        .header('Cache-Control', 'private, no-cache')
        .header('Content-Disposition', `inline; filename="${fileName(receipt.doc_number)}"`);
      return receiptPdf(receipt.lines);
    },
  });

  // ── Giving money back ─────────────────────────────────────────────────────
  // A paid bill is never changed or voided. A credit note gives back dishes with their tax,
  // under its own number, and the money goes back from one of the bill's payments.

  staffRoute(app, deps, {
    method: 'POST',
    url: '/bills/:id/credit-preview',
    access: 'payments.record',
    params: idParams,
    body: creditPreviewBody,
    handler: async ({ tx, auth, params, body }) => {
      const bill = await billFor(tx, auth, params.id);
      return { credit: await creditTotals(tx, bill, body.items) };
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/bills/:id/credit-notes',
    access: 'payments.record',
    approval: 'payments.refund',
    params: idParams,
    body: creditNoteBody,
    handler: async ({ tx, auth, params, body, audit, emit, approverId }) => {
      needsRefundRight(auth, approverId);
      const { bill, visit, branchId } = await lockBill(tx, auth, params.id);
      if (bill.status !== 'issued') throw new AppError(409, 'BILL_IS_VOID', 'This bill was voided.');
      if (bill.paid_paise === 0 && bill.credited_paise === 0) {
        throw new AppError(409, 'USE_VOID', 'Nobody has paid this bill yet. Void it instead.');
      }
      const totals = await creditTotals(tx, bill, body.items);
      const payment = body.refund_payment_id
        ? refundablePayment(bill, body.refund_payment_id, totals.total_paise)
        : null;
      const shift = payment?.method === 'cash' ? await cashShift(tx, auth, branchId) : null;

      const series = await tx
        .selectFrom('bills as b')
        .innerJoin('invoice_series as s', 's.id', 'b.series_id')
        .where('b.id', '=', bill.id)
        .select('s.tax_registration_id')
        .executeTakeFirstOrThrow();
      const { seller, businessDate } = await sellerOf(tx, branchId);
      const number = await takeNumber(tx, {
        restaurantId: auth.restaurantId,
        registrationId: series.tax_registration_id,
        branchId,
        deviceId: auth.deviceId,
        docType: 'credit_note',
        year: financialYear(businessDate),
      });
      const id = randomUUID();
      await tx
        .insertInto('credit_notes')
        .values({
          id,
          restaurant_id: auth.restaurantId,
          branch_id: branchId,
          bill_id: bill.id,
          series_id: number.seriesId,
          doc_seq: number.doc_seq,
          doc_number: number.doc_number,
          reason: body.reason,
          taxable_paise: totals.taxable_paise,
          tax_paise: totals.tax_paise,
          round_off_paise: totals.round_off_paise,
          total_paise: totals.total_paise,
          taxes: JSON.stringify(totals.taxes),
          business_date: businessDate,
          issued_by_staff_id: auth.staffId,
        })
        .execute();
      await tx
        .insertInto('credit_note_items')
        .values(totals.items.map((i) => ({ restaurant_id: auth.restaurantId, credit_note_id: id, ...i })))
        .execute();
      if (payment) {
        await insertRefund(tx, auth, approverId, {
          branchId,
          payment,
          creditNoteId: id,
          amount: totals.total_paise,
          reason: body.reason,
          shiftId: shift?.id ?? null,
          businessDate,
        });
      }
      await audit({
        action: 'credit_note.issued',
        entity_type: 'bill',
        entity_id: bill.id,
        after: {
          number: number.doc_number,
          against: bill.doc_number,
          total_paise: totals.total_paise,
          reason: body.reason,
          ...(payment ? { refunded_by: payment.method } : {}),
          ...(approverId ? { approved_by: approverId } : {}),
        },
      });
      const after = found((await loadBills(tx, { ids: [bill.id] }))[0], 'This bill');
      const note = after.credit_notes.find((c) => c.id === id);
      if (body.print && note) {
        await printTo(
          tx,
          branchId,
          'bill',
          bill.id,
          creditNoteLines(after, note, seller, after.refunds.find((r) => r.credit_note_id === id) ?? null),
        );
      }
      emit(branchId, 'bill.credited', bill.id, visit?.id ?? null);
      if (visit) await closeIfSettled({ tx, auth, emit }, visit);
      return { bill: after, credit_note: note };
    },
  });

  staffRoute(app, deps, {
    method: 'POST',
    url: '/payments/:id/refunds',
    access: 'payments.record',
    approval: 'payments.refund',
    params: idParams,
    body: refundBody,
    handler: async ({ tx, auth, params, body, audit, emit, approverId }) => {
      needsRefundRight(auth, approverId);
      const row = found(
        await tx.selectFrom('payments').where('id', '=', params.id).select('bill_id').executeTakeFirst(),
        'This payment',
      );
      const { bill, visit, branchId } = await lockBill(tx, auth, row.bill_id);
      const payment = found(
        bill.payments.find((p) => p.id === params.id),
        'This payment',
      );
      // Money paid twice can go back as it is. Anything else needs a credit note first, so the
      // tax comes back with it; then only what that note left owed.
      if (!payment.is_excess && body.amount_paise > bill.refund_due_paise) {
        throw new AppError(
          409,
          bill.refund_due_paise ? 'REFUND_EXCEEDS_OWED' : 'NEEDS_CREDIT_NOTE',
          bill.refund_due_paise
            ? `Only ${rupees(bill.refund_due_paise)} is owed to the guest.`
            : 'Give the dishes back with a credit note. The money goes back with it.',
        );
      }
      refundablePayment(bill, payment.id, body.amount_paise);
      const shift = payment.method === 'cash' ? await cashShift(tx, auth, branchId) : null;
      const { businessDate } = await sellerOf(tx, branchId);
      await insertRefund(tx, auth, approverId, {
        branchId,
        payment,
        creditNoteId: payment.is_excess ? null : (bill.credit_notes.at(-1)?.id ?? null),
        amount: body.amount_paise,
        reason: body.reason,
        shiftId: shift?.id ?? null,
        businessDate,
      });
      await audit({
        action: 'refund.recorded',
        entity_type: 'bill',
        entity_id: bill.id,
        after: {
          number: bill.doc_number,
          method: payment.method,
          amount_paise: body.amount_paise,
          reason: body.reason,
          ...(approverId ? { approved_by: approverId } : {}),
        },
      });
      emit(branchId, 'bill.credited', bill.id, visit?.id ?? null);
      if (visit) await closeIfSettled({ tx, auth, emit }, visit);
      return { bill: (await loadBills(tx, { ids: [bill.id] }))[0] };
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
      const ids = await tx
        .selectFrom('cash_shifts')
        .where('branch_id', '=', params.id)
        .orderBy('opened_at', 'desc')
        .limit(60)
        .select('id')
        .execute();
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
  const branch = await tx.selectFrom('bills').where('id', '=', bill.id).select('branch_id').executeTakeFirstOrThrow();
  return printTo(tx, branch.branch_id, 'bill', bill.id, billLines(bill, seller, new Date(bill.issued_at)));
}

/** Sends lines to every bill printer of a branch. False when there is none. */
async function printTo(tx: Tx, branchId: string, kind: 'bill' | 'receipt', entityId: string, lines: PrintLine[]) {
  const printers = await tx
    .selectFrom('printers')
    .where('branch_id', '=', branchId)
    .where('station_id', 'is', null)
    .where('is_active', '=', true)
    .select(['id', 'restaurant_id', 'branch_id'])
    .execute();
  for (const printer of printers) await queueJob(tx, printer, kind, entityId, lines);
  return printers.length > 0;
}

// ── Credit notes and refunds ────────────────────────────────────────────────

/** Cashiers give money back only with a manager's PIN. */
function needsRefundRight(auth: StaffAuth, approverId: string | null) {
  if (!auth.permissions.has('payments.refund') && !approverId) {
    throw new AppError(403, 'APPROVAL_REQUIRED', 'A manager confirms money given back with their PIN.');
  }
}

const CREDIT_PROBLEMS = {
  NOTHING_TO_CREDIT: 'Choose dishes that are worth something.',
  CREDIT_TOO_MANY: 'More of a dish than is left on the bill.',
  NOT_ON_BILL: 'That dish is not on this bill.',
} as const;

/** What this credit note gives back, from the bill and every earlier note on it. */
async function creditTotals(tx: Tx, bill: Bill, take: { bill_item_id: string; quantity: number }[]) {
  const [rows, earlier, taxes, notes] = await Promise.all([
    tx
      .selectFrom('bill_items')
      .where('bill_id', '=', bill.id)
      .select(['id', 'quantity', 'taxable_paise', 'tax_group_id'])
      .execute(),
    tx
      .selectFrom('credit_note_items as ci')
      .innerJoin('credit_notes as c', 'c.id', 'ci.credit_note_id')
      .where('c.bill_id', '=', bill.id)
      .groupBy('ci.bill_item_id')
      .select([
        'ci.bill_item_id',
        sql<number>`sum(ci.quantity)::int`.as('quantity'),
        sql<string>`sum(ci.taxable_paise)`.as('taxable'),
      ])
      .execute(),
    tx
      .selectFrom('bill_taxes')
      .where('bill_id', '=', bill.id)
      .select(['tax_group_id', 'component', 'rate_bps', 'taxable_paise', 'amount_paise'])
      .execute(),
    tx
      .selectFrom('credit_notes')
      .where('bill_id', '=', bill.id)
      .select(['taxes', 'round_off_paise', 'total_paise'])
      .execute(),
  ]);
  const given = notes.flatMap((c) => c.taxes as StoredCreditTax[]);
  const items: CreditableItem[] = rows.map((r) => {
    const before = earlier.find((e) => e.bill_item_id === r.id);
    return {
      id: r.id,
      quantity: r.quantity,
      taxable_paise: Number(r.taxable_paise),
      tax_group_id: r.tax_group_id,
      credited_quantity: before?.quantity ?? 0,
      credited_taxable_paise: Number(before?.taxable ?? 0),
    };
  });
  const creditable: CreditableTax[] = taxes.map((t) => ({
    tax_group_id: t.tax_group_id,
    component: t.component,
    rate_bps: t.rate_bps,
    taxable_paise: Number(t.taxable_paise),
    amount_paise: Number(t.amount_paise),
    credited_paise: given
      .filter((g) => g.tax_group_id === t.tax_group_id && g.component === t.component)
      .reduce((a, g) => a + g.amount_paise, 0),
  }));
  try {
    return creditNote({
      items,
      taxes: creditable,
      roundOffPaise: bill.round_off_paise,
      creditedRoundOffPaise: notes.reduce((a, c) => a + c.round_off_paise, 0),
      billTotalPaise: bill.total_paise,
      creditedTotalPaise: notes.reduce((a, c) => a + Number(c.total_paise), 0),
      take,
    });
  } catch (problem) {
    if (problem instanceof CreditProblem) throw new AppError(409, problem.code, CREDIT_PROBLEMS[problem.code]);
    throw problem;
  }
}

/** A payment of this bill that still has this much to give back, confirmed by a person. */
function refundablePayment(bill: Bill, paymentId: string, amount: number) {
  const payment = bill.payments.find((p) => p.id === paymentId && p.status === 'succeeded');
  if (!payment) throw new AppError(409, 'NOT_THIS_BILL', 'That payment is not on this bill.');
  if (payment.verification === 'gateway') {
    throw new AppError(409, 'GATEWAY_REFUND', 'Online payments are refunded through the payment gateway.');
  }
  if (amount > payment.refundable_paise) {
    throw new AppError(
      409,
      'REFUND_EXCEEDS_PAYMENT',
      `Only ${rupees(payment.refundable_paise)} of that payment is left to give back.`,
    );
  }
  return payment;
}

/** Cash goes back out of this till's open drawer, so the count stays right. */
async function cashShift(tx: Tx, auth: StaffAuth, branchId: string) {
  const shift = await openShiftOf(tx, auth);
  if (!shift || shift.branch_id !== branchId) throw noShift();
  return shift;
}

async function insertRefund(
  tx: Tx,
  auth: StaffAuth,
  approverId: string | null,
  r: {
    branchId: string;
    payment: { id: string; method: Bill['payments'][number]['method'] };
    creditNoteId: string | null;
    amount: number;
    reason: string;
    shiftId: string | null;
    businessDate: string;
  },
) {
  await tx
    .insertInto('refunds')
    .values({
      id: randomUUID(),
      restaurant_id: auth.restaurantId,
      branch_id: r.branchId,
      payment_id: r.payment.id,
      credit_note_id: r.creditNoteId,
      amount_paise: r.amount,
      method: r.payment.method,
      status: 'succeeded',
      reason: r.reason,
      shift_id: r.shiftId,
      requested_by_staff_id: auth.staffId,
      approved_by_staff_id: approverId ?? auth.staffId,
      idempotency_key: randomUUID(),
      business_date: r.businessDate,
    })
    .execute();
}

// ── Receipts ────────────────────────────────────────────────────────────────

const fileName = (number: string) => `bill-${number.replaceAll('/', '-')}.pdf`;

/** The bill as it was printed, then each credit note on it. */
async function receiptOf(tx: Tx, billId: string, pdfUrl: string): Promise<Receipt> {
  const bill = found((await loadBills(tx, { ids: [billId] }))[0], 'This bill');
  const row = await tx.selectFrom('bills').where('id', '=', billId).select('seller_snapshot').executeTakeFirstOrThrow();
  const seller = row.seller_snapshot as Seller;
  const lines = billLines(bill, seller, new Date(bill.issued_at));
  for (const note of bill.credit_notes) {
    lines.push({ text: '' });
    lines.push(...creditNoteLines(bill, note, seller, bill.refunds.find((r) => r.credit_note_id === note.id) ?? null));
  }
  return {
    restaurant: seller.restaurant,
    doc_number: bill.doc_number,
    total_paise: bill.total_paise,
    issued_at: bill.issued_at,
    lines,
    pdf_url: pdfUrl,
  };
}
