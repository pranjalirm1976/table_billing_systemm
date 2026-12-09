// What a visit still owes, and what its bills would be. The numbers come from
// packages/domain, the same function the cashier's preview uses.
import type { BillTotalsView, DocumentType } from '@pos/contracts';
import { type BillTotals, calculateBill, type Discount, type TaxComponent, type TaxGroupRates } from '@pos/domain';
import { sql } from 'kysely';
import type { Tx } from '../../db/index.ts';
import { AppError } from '../../http/errors.ts';

export type OpenLine = {
  id: string;
  description: string;
  unit_price_paise: number;
  price_includes_tax: boolean;
  tax_group_id: string | null;
  /** Served, not cancelled and not on a bill that stands. */
  open: number;
};

/** The dishes of a visit that no standing bill covers yet, in the order they were ordered. */
export async function openLines(tx: Tx, visitId: string): Promise<OpenLine[]> {
  const rows = await tx
    .selectFrom('order_items as i')
    .innerJoin('orders as o', 'o.id', 'i.order_id')
    .where('o.table_session_id', '=', visitId)
    .where('o.status', '=', 'confirmed')
    .orderBy('o.order_no')
    .orderBy('i.line_no')
    .select([
      'i.id',
      'i.item_name',
      'i.variant_name',
      'i.price_includes_tax',
      'i.tax_group_id',
      sql<string>`i.unit_price_paise + i.modifiers_paise`.as('unit'),
      sql<string>`(select string_agg(m.option_name, ', ' order by m.option_name)
        from app.order_item_modifiers m where m.order_item_id = i.id)`.as('options'),
      sql<number>`(i.quantity - i.cancelled_quantity - coalesce((
        select sum(bi.quantity) from app.bill_items bi join app.bills b on b.id = bi.bill_id
        where bi.order_item_id = i.id and b.status <> 'void'), 0))::int`.as('open'),
    ])
    .execute();
  return rows.map((r) => ({
    id: r.id,
    description: [r.variant_name === 'Regular' ? r.item_name : `${r.item_name} (${r.variant_name})`, r.options]
      .filter(Boolean)
      .join(', '),
    unit_price_paise: Number(r.unit),
    price_includes_tax: r.price_includes_tax,
    tax_group_id: r.tax_group_id,
    open: r.open,
  }));
}

export type Seller = {
  restaurant: string;
  legal_name: string;
  branch: string;
  address: string | null;
  phone: string | null;
  fssai_number: string | null;
  gstin: string | null;
  state_code: string;
  scheme: 'regular' | 'composition' | 'unregistered';
  is_union_territory: boolean;
};

/** Who sells, as printed on the bill, the document this makes, and the business day. */
export async function sellerOf(tx: Tx, branchId: string) {
  const row = await tx
    .selectFrom('branches as b')
    .innerJoin('restaurants as r', 'r.id', 'b.restaurant_id')
    .innerJoin('tax_registrations as t', 't.id', 'b.tax_registration_id')
    .where('b.id', '=', branchId)
    .select([
      'r.name as restaurant',
      't.legal_name',
      'b.name as branch',
      'b.address',
      'b.phone',
      'b.fssai_number',
      't.gstin',
      't.state_code',
      't.scheme',
      't.is_union_territory',
      't.id as registration_id',
      sql<string>`app.business_date(now(), b.timezone, b.business_day_start)::text`.as('business_date'),
    ])
    .executeTakeFirstOrThrow();
  const { registration_id, business_date, ...seller } = row;
  const docType: DocumentType =
    seller.scheme === 'regular' ? 'tax_invoice' : seller.scheme === 'composition' ? 'bill_of_supply' : 'receipt';
  return { seller: seller as Seller, docType, registrationId: registration_id, businessDate: business_date };
}

/**
 * The rates of these groups on that day. GST is stored as CGST + SGST; in a union
 * territory the second half is UTGST on the bill.
 */
export async function ratesOn(tx: Tx, groupIds: string[], day: string, unionTerritory: boolean) {
  if (!groupIds.length) return [];
  const rows = await tx
    .selectFrom('tax_rates')
    .where('tax_group_id', 'in', groupIds)
    .where('effective_from', '<=', day)
    .where((eb) => eb.or([eb('effective_to', 'is', null), eb('effective_to', '>', day)]))
    .orderBy('component')
    .select(['tax_group_id', 'component', 'rate_bps'])
    .execute();
  const groups = new Map<string, TaxGroupRates>();
  for (const row of rows) {
    const group = groups.get(row.tax_group_id) ?? { id: row.tax_group_id, rates: [] };
    const component = (row.component === 'sgst' && unionTerritory ? 'utgst' : row.component) as TaxComponent;
    group.rates.push({ component, rate_bps: row.rate_bps });
    groups.set(row.tax_group_id, group);
  }
  // CGST before SGST, as people read them.
  const order = ['cgst', 'sgst', 'utgst', 'igst', 'cess', 'vat'];
  for (const group of groups.values())
    group.rates.sort((a, b) => order.indexOf(a.component) - order.indexOf(b.component));
  return [...groups.values()];
}

export type Part = { lines: (OpenLine & { quantity: number })[] };

/** Which dishes go on which bill: everything open on one, or the parts the cashier chose. */
export function choose(lines: OpenLine[], parts?: { items: { order_item_id: string; quantity: number }[] }[]): Part[] {
  if (!parts) {
    const all = lines.filter((l) => l.open > 0).map((l) => ({ ...l, quantity: l.open }));
    if (!all.length) throw new AppError(409, 'NOTHING_TO_BILL', 'Everything at this table is billed already.');
    return [{ lines: all }];
  }
  const byId = new Map(lines.map((l) => [l.id, l]));
  const taken = new Map<string, number>();
  return parts.map((part) => {
    const chosen = new Map<string, number>();
    for (const item of part.items)
      chosen.set(item.order_item_id, (chosen.get(item.order_item_id) ?? 0) + item.quantity);
    return {
      lines: [...chosen].map(([id, quantity]) => {
        const line = byId.get(id);
        const total = (taken.get(id) ?? 0) + quantity;
        if (!line || total > line.open) {
          throw new AppError(409, 'ITEM_ALREADY_BILLED', 'A dish is already on another bill. Load the table again.');
        }
        taken.set(id, total);
        return { ...line, quantity };
      }),
    };
  });
}

export function calculate(part: Part, groups: TaxGroupRates[], discount: Discount | null, docType: DocumentType) {
  return calculateBill({
    lines: part.lines.map((l) => ({
      id: l.id,
      quantity: l.quantity,
      unit_price_paise: l.unit_price_paise,
      price_includes_tax: l.price_includes_tax,
      tax_group_id: l.tax_group_id,
    })),
    groups,
    discount,
    docType,
  });
}

/** For the screen: the same totals, with the dishes' names. */
export function view(part: Part, totals: BillTotals, docType: DocumentType): BillTotalsView {
  return {
    doc_type: docType,
    items: totals.lines.map((l, i) => ({
      id: l.id,
      order_item_id: l.id,
      description: part.lines[i]?.description ?? '',
      quantity: l.quantity,
      unit_price_paise: l.unit_price_paise,
      gross_paise: l.gross_paise,
      discount_paise: l.discount_paise,
      taxable_paise: l.taxable_paise,
      credited_quantity: 0,
    })),
    taxes: mergeTaxes(totals.taxes),
    items_paise: totals.items_paise,
    discount_paise: totals.discount_paise,
    taxable_paise: totals.taxable_paise,
    tax_paise: totals.tax_paise,
    round_off_paise: totals.round_off_paise,
    total_paise: totals.total_paise,
  };
}

/** Two groups at the same rate print as one line: "CGST 2.5% on ₹828.00". */
export function mergeTaxes(
  taxes: { component: string; rate_bps: number; taxable_paise: number; amount_paise: number }[],
) {
  const merged = new Map<
    string,
    { component: string; rate_bps: number; taxable_paise: number; amount_paise: number }
  >();
  for (const t of taxes) {
    const key = `${t.component}:${t.rate_bps}`;
    const seen = merged.get(key);
    if (seen) {
      seen.taxable_paise += t.taxable_paise;
      seen.amount_paise += t.amount_paise;
    } else
      merged.set(key, {
        component: t.component,
        rate_bps: t.rate_bps,
        taxable_paise: t.taxable_paise,
        amount_paise: t.amount_paise,
      });
  }
  return [...merged.values()];
}

/** '2026-12-09' → '2627': April to March. */
export function financialYear(day: string) {
  const [year = 0, month = 0] = day.split('-').map(Number);
  const start = month >= 4 ? year : year - 1;
  return `${String(start % 100).padStart(2, '0')}${String((start + 1) % 100).padStart(2, '0')}`;
}
