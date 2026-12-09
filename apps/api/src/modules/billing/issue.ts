// Issuing and voiding bills. An issued bill never changes: a correction is a void and a
// new bill with a new number, or after payment a credit note.
import { randomUUID } from 'node:crypto';
import type { DocumentType } from '@pos/contracts';
import { type Discount, discountAmount } from '@pos/domain';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import { AppError } from '../../http/errors.ts';
import { newToken } from '../../http/secrets.ts';
import type { StaffAuth } from '../../http/session.ts';
import { calculate, choose, financialYear, openLines, type Part, ratesOn, sellerOf } from './calc.ts';

export type BillRequest = {
  parts?: { items: { order_item_id: string; quantity: number }[] }[];
  discount?: (Discount & { reason: string }) | null;
  buyer?: { name: string; gstin: string | null } | null;
};

/** Every bill this request would make, worked out and checked, but not saved. */
export async function plan(tx: Tx, visit: { id: string; branch_id: string }, request: BillRequest) {
  const lines = await openLines(tx, visit.id);
  const parts = choose(lines, request.parts);
  const { seller, docType, registrationId, businessDate } = await sellerOf(tx, visit.branch_id);
  if (request.buyer?.gstin && docType !== 'tax_invoice') {
    throw new AppError(400, 'INVALID_INPUT', 'Only a GST registered restaurant can bill to a GSTIN.');
  }
  const groupIds = [...new Set(lines.flatMap((l) => (l.tax_group_id ? [l.tax_group_id] : [])))];
  const groups = await ratesOn(tx, groupIds, businessDate, seller.is_union_territory);
  const discount = request.discount ?? null;
  if (discount?.kind === 'fixed' && parts.length > 1) {
    throw new AppError(400, 'INVALID_INPUT', 'Split bills take a discount in percent, so each part gets its share.');
  }
  const bills = parts.map((part) => ({ part, totals: calculate(part, groups, discount, docType) }));
  const unbilled =
    lines.reduce((sum, l) => sum + l.open, 0) -
    parts.reduce((s, p) => s + p.lines.reduce((a, l) => a + l.quantity, 0), 0);
  return { bills, seller, docType, registrationId, businessDate, unbilled };
}

/**
 * A discount above the person's own limit needs someone whose limit covers it. The limit
 * is a share of the dishes, so a fixed amount is compared as a share too.
 */
export async function checkDiscount(
  tx: Tx,
  auth: StaffAuth,
  approverId: string | null,
  discount: Discount | null,
  itemsPaise: number,
) {
  if (!discount) return;
  if (!auth.permissions.has('bills.discount')) {
    throw new AppError(403, 'FORBIDDEN', 'You may not give discounts. Ask a manager.');
  }
  const amount = discountAmount(discount, itemsPaise);
  const within = (limitBps: number) => amount * 10_000 <= itemsPaise * limitBps;
  if (within(auth.maxDiscountBps)) return;
  if (!approverId) {
    throw new AppError(
      403,
      'APPROVAL_REQUIRED',
      `Your limit is ${auth.maxDiscountBps / 100}%. A manager confirms with their PIN.`,
      {
        limit_bps: auth.maxDiscountBps,
      },
    );
  }
  const approver = await tx
    .selectFrom('staff_members as s')
    .innerJoin('roles as r', 'r.id', 's.role_id')
    .where('s.id', '=', approverId)
    .select('r.max_discount_bps')
    .executeTakeFirst();
  if (!approver || !within(approver.max_discount_bps)) {
    throw new AppError(403, 'APPROVAL_REQUIRED', 'This discount is above that person’s limit too.', {
      limit_bps: approver?.max_discount_bps ?? 0,
    });
  }
}

/** The till's own series for this kind of document and year, made at its first bill. */
async function seriesFor(
  tx: Tx,
  where: {
    restaurantId: string;
    registrationId: string;
    branchId: string;
    deviceId: string | null;
    docType: DocumentType | 'credit_note';
    year: string;
  },
) {
  const find = () =>
    tx
      .selectFrom('invoice_series')
      .where('branch_id', '=', where.branchId)
      .where((eb) => (where.deviceId ? eb('device_id', '=', where.deviceId) : eb('device_id', 'is', null)))
      .where('doc_type', '=', where.docType)
      .where('financial_year', '=', where.year)
      .select('id')
      .executeTakeFirst();
  const existing = await find();
  if (existing) return existing.id;
  // Two tills making their first bill at once must not pick the same prefix.
  await tx.selectFrom('tax_registrations').where('id', '=', where.registrationId).select('id').forUpdate().execute();
  const again = await find();
  if (again) return again.id;
  const letter = where.docType === 'credit_note' ? 'C' : 'A';
  const { count } = await tx
    .selectFrom('invoice_series')
    .where('tax_registration_id', '=', where.registrationId)
    .where('financial_year', '=', where.year)
    .where('prefix', 'like', `${letter}%`)
    .select(sql<number>`count(*)::int`.as('count'))
    .executeTakeFirstOrThrow();
  const { id } = await tx
    .insertInto('invoice_series')
    .values({
      restaurant_id: where.restaurantId,
      tax_registration_id: where.registrationId,
      branch_id: where.branchId,
      device_id: where.deviceId,
      doc_type: where.docType,
      prefix: `${letter}${count + 1}`,
      financial_year: where.year,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return id;
}

/** The next number of a series. The row lock keeps numbers without gaps. */
export async function takeNumber(tx: Tx, where: Parameters<typeof seriesFor>[1]) {
  const seriesId = await seriesFor(tx, where);
  const { rows } = await sql<{ doc_seq: number; doc_number: string }>`
    select * from app.take_document_number(${seriesId})`.execute(tx);
  const taken = rows[0];
  if (!taken) throw new Error('No document number');
  return { seriesId, ...taken };
}

/** Saves the planned bills as issued documents. The visit must be locked. */
export async function issue(
  tx: Tx,
  auth: StaffAuth,
  visit: { id: string; branch_id: string },
  planned: Awaited<ReturnType<typeof plan>>,
  request: BillRequest,
  { replaces = null, approverId = null }: { replaces?: string | null; approverId?: string | null } = {},
) {
  const ids: string[] = [];
  for (const { part, totals } of planned.bills) {
    const id = randomUUID();
    ids.push(id);
    await tx
      .insertInto('bills')
      .values({
        id,
        restaurant_id: auth.restaurantId,
        branch_id: visit.branch_id,
        table_session_id: visit.id,
        doc_type: planned.docType,
        business_date: planned.businessDate,
        buyer_name: request.buyer?.name ?? null,
        buyer_gstin: request.buyer?.gstin ?? null,
        replaces_bill_id: replaces,
      })
      .execute();
    await insertParts(tx, auth.restaurantId, id, part, totals);
    if (request.discount && totals.discount_paise > 0) {
      await tx
        .insertInto('bill_discounts')
        .values({
          restaurant_id: auth.restaurantId,
          bill_id: id,
          kind: request.discount.kind,
          value: request.discount.value,
          amount_paise: totals.discount_paise,
          reason: request.discount.reason,
          applied_by_staff_id: auth.staffId,
          approved_by_staff_id: approverId,
        })
        .execute();
    }
    const number = await takeNumber(tx, {
      restaurantId: auth.restaurantId,
      registrationId: planned.registrationId,
      branchId: visit.branch_id,
      deviceId: auth.deviceId,
      docType: planned.docType,
      year: financialYear(planned.businessDate),
    });
    await tx
      .updateTable('bills')
      .set({
        status: 'issued',
        series_id: number.seriesId,
        doc_seq: number.doc_seq,
        doc_number: number.doc_number,
        issued_at: sql<Date>`now()`,
        issued_by_staff_id: auth.staffId,
        seller_snapshot: JSON.stringify(planned.seller),
        items_paise: totals.items_paise,
        discount_paise: totals.discount_paise,
        taxable_paise: totals.taxable_paise,
        tax_paise: totals.tax_paise,
        round_off_paise: totals.round_off_paise,
        total_paise: totals.total_paise,
        public_token: newToken(),
      })
      .where('id', '=', id)
      .execute();
  }
  await tx.updateTable('table_sessions').set({ status: 'billing' }).where('id', '=', visit.id).execute();
  return ids;
}

async function insertParts(
  tx: Tx,
  restaurantId: string,
  billId: string,
  part: Part,
  totals: ReturnType<typeof calculate>,
) {
  const groupIds = [...new Set(part.lines.flatMap((l) => (l.tax_group_id ? [l.tax_group_id] : [])))];
  const hsn = groupIds.length
    ? await tx.selectFrom('tax_groups').where('id', 'in', groupIds).select(['id', 'hsn_sac']).execute()
    : [];
  const hsnOf = new Map(hsn.map((g) => [g.id, g.hsn_sac]));
  await tx
    .insertInto('bill_items')
    .values(
      totals.lines.map((l, i) => ({
        restaurant_id: restaurantId,
        bill_id: billId,
        order_item_id: l.id,
        description: part.lines[i]?.description ?? '',
        hsn_sac: l.tax_group_id ? (hsnOf.get(l.tax_group_id) ?? null) : null,
        quantity: l.quantity,
        unit_price_paise: l.unit_price_paise,
        gross_paise: l.gross_paise,
        discount_paise: l.discount_paise,
        taxable_paise: l.taxable_paise,
        tax_group_id: l.tax_group_id,
      })),
    )
    .execute();
  if (totals.taxes.length) {
    await tx
      .insertInto('bill_taxes')
      .values(
        totals.taxes.map((t) => ({
          restaurant_id: restaurantId,
          bill_id: billId,
          tax_group_id: t.tax_group_id,
          component: t.component,
          rate_bps: t.rate_bps,
          taxable_paise: t.taxable_paise,
          amount_paise: t.amount_paise,
        })),
      )
      .execute();
  }
}

/** The visit goes back to ordering once no bill of it stands. */
export async function reopenIfUnbilled(tx: Tx, visitId: string) {
  await tx
    .updateTable('table_sessions')
    .set({ status: 'open' })
    .where('id', '=', visitId)
    .where('status', '=', 'billing')
    .where((eb) =>
      eb.not(
        eb.exists(
          eb.selectFrom('bills').where('table_session_id', '=', visitId).where('status', '=', 'issued').select('id'),
        ),
      ),
    )
    .execute();
}
