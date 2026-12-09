// Bills as screens and printers see them.
import type { Bill, DocumentType, Payment, PrintLine } from '@pos/contracts';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import { tablesOf } from '../orders/index.ts';
import type { Seller } from './calc.ts';
import { mergeTaxes } from './calc.ts';

export async function loadBills(tx: Tx, where: { ids?: string[]; visitId?: string }): Promise<Bill[]> {
  let query = tx
    .selectFrom('bills as b')
    .leftJoin('staff_members as s', 's.id', 'b.issued_by_staff_id')
    .where('b.status', '<>', 'draft');
  if (where.ids)
    query = query.where('b.id', 'in', where.ids.length ? where.ids : ['00000000-0000-0000-0000-000000000000']);
  if (where.visitId) query = query.where('b.table_session_id', '=', where.visitId);
  const bills = await query
    .orderBy('b.issued_at')
    .orderBy('b.doc_seq')
    .select([
      'b.id',
      'b.status',
      'b.doc_type',
      'b.doc_number',
      'b.table_session_id',
      'b.issued_at',
      's.display_name as issued_by',
      'b.buyer_name',
      'b.buyer_gstin',
      'b.items_paise',
      'b.discount_paise',
      'b.taxable_paise',
      'b.tax_paise',
      'b.round_off_paise',
      'b.total_paise',
      'b.void_reason',
      'b.replaces_bill_id',
      tablesOf(sql.ref('b.table_session_id')).as('table'),
      sql<string | null>`(select string_agg(d.reason, '; ') from app.bill_discounts d where d.bill_id = b.id)`.as(
        'discount_reason',
      ),
    ])
    .execute();
  if (!bills.length) return [];
  const ids = bills.map((b) => b.id);
  const [items, taxes, payments] = await Promise.all([
    tx
      .selectFrom('bill_items')
      .where('bill_id', 'in', ids)
      .orderBy('id')
      .select([
        'id',
        'bill_id',
        'order_item_id',
        'description',
        'quantity',
        'unit_price_paise',
        'gross_paise',
        'discount_paise',
        'taxable_paise',
      ])
      .execute(),
    tx
      .selectFrom('bill_taxes')
      .where('bill_id', 'in', ids)
      .select(['bill_id', 'component', 'rate_bps', 'taxable_paise', 'amount_paise'])
      .execute(),
    tx
      .selectFrom('payments as p')
      .leftJoin('staff_members as s', 's.id', 'p.recorded_by_staff_id')
      .where('p.bill_id', 'in', ids)
      .orderBy('p.created_at')
      .select([
        'p.id',
        'p.bill_id',
        'p.method',
        'p.status',
        'p.verification',
        'p.amount_paise',
        'p.tip_paise',
        'p.cash_tendered_paise',
        'p.reference',
        'p.is_excess',
        's.display_name as recorded_by',
        'p.created_at',
      ])
      .execute(),
  ]);
  // Items keep the order of the dishes on the order, which is the order they were inserted.
  const order = await tx
    .selectFrom('bill_items as bi')
    .innerJoin('order_items as i', 'i.id', 'bi.order_item_id')
    .innerJoin('orders as o', 'o.id', 'i.order_id')
    .where('bi.bill_id', 'in', ids)
    .select(['bi.id', 'o.order_no', 'i.line_no'])
    .execute();
  const rank = new Map(order.map((r) => [r.id, r.order_no * 1000 + r.line_no]));
  const n = Number;
  return bills.map((b) => {
    const own = payments.filter((p) => p.bill_id === b.id);
    const paid = own.filter((p) => p.status === 'succeeded' && !p.is_excess).reduce((a, p) => a + n(p.amount_paise), 0);
    return {
      id: b.id,
      status: b.status as 'issued' | 'void',
      doc_type: b.doc_type as DocumentType,
      doc_number: b.doc_number ?? '',
      table: b.table,
      table_session_id: b.table_session_id,
      issued_at: new Date(b.issued_at ?? 0).toISOString(),
      issued_by: b.issued_by,
      discount_reason: b.discount_reason,
      buyer_name: b.buyer_name,
      buyer_gstin: b.buyer_gstin,
      items: items
        .filter((i) => i.bill_id === b.id)
        .sort((x, y) => (rank.get(x.id) ?? 0) - (rank.get(y.id) ?? 0))
        .map((i) => ({
          id: i.id,
          order_item_id: i.order_item_id,
          description: i.description,
          quantity: i.quantity,
          unit_price_paise: n(i.unit_price_paise),
          gross_paise: n(i.gross_paise),
          discount_paise: n(i.discount_paise),
          taxable_paise: n(i.taxable_paise),
        })),
      taxes: mergeTaxes(
        taxes
          .filter((t) => t.bill_id === b.id)
          .map((t) => ({
            component: t.component,
            rate_bps: t.rate_bps,
            taxable_paise: n(t.taxable_paise),
            amount_paise: n(t.amount_paise),
          })),
      ),
      items_paise: n(b.items_paise),
      discount_paise: n(b.discount_paise),
      taxable_paise: n(b.taxable_paise),
      tax_paise: n(b.tax_paise),
      round_off_paise: b.round_off_paise,
      total_paise: n(b.total_paise),
      paid_paise: paid,
      due_paise: b.status === 'issued' ? n(b.total_paise) - paid : 0,
      payments: own.map(
        (p): Payment => ({
          id: p.id,
          method: p.method,
          status: p.status,
          verification: p.verification,
          amount_paise: n(p.amount_paise),
          tip_paise: n(p.tip_paise),
          cash_tendered_paise: p.cash_tendered_paise === null ? null : n(p.cash_tendered_paise),
          reference: p.reference,
          recorded_by: p.recorded_by,
          created_at: new Date(p.created_at).toISOString(),
        }),
      ),
      void_reason: b.void_reason,
      replaces_bill_id: b.replaces_bill_id,
    };
  });
}

// ── On paper ────────────────────────────────────────────────────────────────

const TITLES: Record<DocumentType, string> = {
  tax_invoice: 'TAX INVOICE',
  bill_of_supply: 'BILL OF SUPPLY',
  receipt: 'RECEIPT',
};
const NAMES: Record<string, string> = {
  cgst: 'CGST',
  sgst: 'SGST',
  utgst: 'UTGST',
  igst: 'IGST',
  cess: 'Cess',
  vat: 'VAT',
};

/** 86940 → '869.40', -40 → '-0.40'. The printer has no ₹; the amounts line up on the right. */
export const amount = (paise: number) => {
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  return `${sign}${Math.floor(abs / 100).toLocaleString('en-IN')}.${String(abs % 100).padStart(2, '0')}`;
};
const percent = (bps: number) => `${bps / 100}%`;

export function billLines(bill: Bill, seller: Seller, at: Date): PrintLine[] {
  const lines: PrintLine[] = [
    { text: seller.restaurant, big: true, bold: true, center: true },
    ...(seller.legal_name !== seller.restaurant ? [{ text: seller.legal_name, center: true }] : []),
    ...(seller.address ? [{ text: seller.address, center: true }] : []),
    ...(seller.phone ? [{ text: `Phone ${seller.phone}`, center: true }] : []),
    ...(seller.gstin ? [{ text: `GSTIN ${seller.gstin}`, center: true }] : []),
    ...(seller.fssai_number ? [{ text: `FSSAI ${seller.fssai_number}`, center: true }] : []),
    { rule: true },
    { text: TITLES[bill.doc_type], bold: true, center: true },
    { text: `No ${bill.doc_number}`, right: at.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }) },
    {
      text: bill.table ? `Table ${bill.table}` : '',
      right: at.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
    },
  ];
  if (bill.buyer_name) lines.push({ text: `To ${bill.buyer_name}` });
  if (bill.buyer_gstin) lines.push({ text: `GSTIN ${bill.buyer_gstin}` });
  lines.push({ rule: true });
  for (const item of bill.items) {
    lines.push({ text: `${item.quantity} x ${item.description}`, right: amount(item.gross_paise) });
  }
  lines.push({ rule: true });
  lines.push({ text: 'Items', right: amount(bill.items_paise) });
  if (bill.discount_paise) {
    lines.push({
      text: `Discount${bill.discount_reason ? ` (${bill.discount_reason})` : ''}`,
      right: amount(-bill.discount_paise),
    });
  }
  if (bill.doc_type === 'tax_invoice') {
    lines.push({ text: 'Taxable value', right: amount(bill.taxable_paise) });
    for (const tax of bill.taxes) {
      lines.push({
        text: `${NAMES[tax.component] ?? tax.component} ${percent(tax.rate_bps)}`,
        right: amount(tax.amount_paise),
      });
    }
  }
  if (bill.round_off_paise) lines.push({ text: 'Round off', right: amount(bill.round_off_paise) });
  lines.push({ rule: true });
  lines.push({ text: 'TOTAL', right: `Rs ${amount(bill.total_paise)}`, big: true, bold: true });
  lines.push({ rule: true });
  if (bill.doc_type === 'bill_of_supply') {
    lines.push({ text: 'Composition taxable person, not eligible to collect tax on supplies.' });
  }
  if (bill.doc_type === 'receipt') lines.push({ text: 'No GST charged.' });
  lines.push({ text: 'Thank you', center: true });
  return lines;
}
