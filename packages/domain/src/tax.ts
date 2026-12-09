// The bill calculation. The screen's preview and the issued bill both come from here,
// so what the cashier sees is what is printed. Integers only: paise and basis points.
//
// Order (docs/architecture/04 §4.9): line amounts → discount shared across lines in
// proportion → taxable value per tax group → each tax component rounded to a paisa →
// total rounded to a rupee, the difference shown as round-off.

export type TaxComponent = 'cgst' | 'sgst' | 'utgst' | 'igst' | 'cess' | 'vat';
/** Regular GST: tax invoice. Composition: bill of supply. Not registered: receipt. */
export type DocumentType = 'tax_invoice' | 'bill_of_supply' | 'receipt';

export type BillLineInput = {
  id: string;
  quantity: number;
  /** Per unit, with the price of its options. */
  unit_price_paise: number;
  /** The menu price already contains the tax: the guest pays the menu price. */
  price_includes_tax: boolean;
  /** Null: no tax was set up for this dish. */
  tax_group_id: string | null;
};
export type TaxGroupRates = { id: string; rates: { component: TaxComponent; rate_bps: number }[] };
export type Discount = { kind: 'percent'; value: number } | { kind: 'fixed'; value: number };

export type BillLine = BillLineInput & { gross_paise: number; discount_paise: number; taxable_paise: number };
export type BillTax = {
  tax_group_id: string;
  component: TaxComponent;
  rate_bps: number;
  taxable_paise: number;
  amount_paise: number;
};
export type BillTotals = {
  lines: BillLine[];
  taxes: BillTax[];
  items_paise: number;
  discount_paise: number;
  taxable_paise: number;
  tax_paise: number;
  round_off_paise: number;
  total_paise: number;
};

/** a / b to the nearest integer, halves up. For non-negative a and positive b. */
export const divRound = (a: number, b: number) => Math.floor((2 * a + b) / (2 * b));

/**
 * Shares `total` in proportion to `weights`, in whole paise that add up exactly. The
 * paise left over go to the largest remainders, ties to the earlier line.
 */
export function shareOut(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0 || total === 0) return weights.map(() => 0);
  const shares = weights.map((w) => Math.floor((total * w) / sum));
  let left = total - shares.reduce((a, b) => a + b, 0);
  const order = weights.map((w, i) => ({ i, rest: (total * w) % sum })).sort((a, b) => b.rest - a.rest || a.i - b.i);
  for (const { i } of order) {
    if (left-- <= 0) break;
    shares[i] = (shares[i] ?? 0) + 1;
  }
  return shares;
}

/** What a discount takes off `items_paise`: never more than that. */
export function discountAmount(discount: Discount | null, items: number) {
  if (!discount) return 0;
  return discount.kind === 'percent'
    ? divRound(items * Math.min(discount.value, 10_000), 10_000)
    : Math.min(discount.value, items);
}

export function calculateBill({
  lines: input,
  groups,
  discount = null,
  docType,
}: {
  lines: BillLineInput[];
  groups: TaxGroupRates[];
  discount?: Discount | null;
  docType: DocumentType;
}): BillTotals {
  const gross = input.map((l) => l.quantity * l.unit_price_paise);
  const items = gross.reduce((a, b) => a + b, 0);
  const discountTotal = discountAmount(discount, items);
  const lineDiscounts = shareOut(discountTotal, gross);
  const net = gross.map((g, i) => g - (lineDiscounts[i] ?? 0));
  const taxable = [...net];
  const taxes: BillTax[] = [];

  // Only a tax invoice may show tax. A bill of supply or receipt charges the price as it is.
  if (docType === 'tax_invoice') {
    for (const group of groups) {
      const rates = group.rates.filter((r) => r.rate_bps > 0);
      const all = rates.reduce((a, r) => a + r.rate_bps, 0);
      if (!all) continue;
      const mine = input.flatMap((l, i) => (l.tax_group_id === group.id ? [i] : []));
      if (!mine.length) continue;
      const exclusive = mine.filter((i) => !input[i]?.price_includes_tax);
      const inclusive = mine.filter((i) => input[i]?.price_includes_tax);
      const sum = (list: number[]) => list.reduce((a, i) => a + (net[i] ?? 0), 0);
      const outside = sum(exclusive);
      const inside = sum(inclusive);
      // Tax inside a price: each component's share of the price, and the rest is taxable.
      const insideTax = rates.map((r) => divRound(inside * r.rate_bps, 10_000 + all));
      const insideTaxable = inside - insideTax.reduce((a, b) => a + b, 0);
      shareOut(
        insideTaxable,
        inclusive.map((i) => net[i] ?? 0),
      ).forEach((share, k) => {
        taxable[inclusive[k] ?? 0] = share;
      });
      rates.forEach((rate, k) => {
        taxes.push({
          tax_group_id: group.id,
          component: rate.component,
          rate_bps: rate.rate_bps,
          taxable_paise: outside + insideTaxable,
          amount_paise: divRound(outside * rate.rate_bps, 10_000) + (insideTax[k] ?? 0),
        });
      });
    }
  }

  const taxableTotal = taxable.reduce((a, b) => a + b, 0);
  const taxTotal = taxes.reduce((a, t) => a + t.amount_paise, 0);
  const exact = taxableTotal + taxTotal;
  const total = divRound(exact, 100) * 100;
  return {
    lines: input.map((l, i) => ({
      ...l,
      gross_paise: gross[i] ?? 0,
      discount_paise: lineDiscounts[i] ?? 0,
      taxable_paise: taxable[i] ?? 0,
    })),
    taxes,
    items_paise: items,
    discount_paise: discountTotal,
    taxable_paise: taxableTotal,
    tax_paise: taxTotal,
    round_off_paise: total - exact,
    total_paise: total,
  };
}

/**
 * An equal split: one bill, several payments. Whole rupees where the total allows,
 * the larger shares first, so the parts always add up to the bill.
 */
export function splitEqually(total: number, parts: number): number[] {
  const n = Math.max(1, Math.floor(parts));
  if (total % 100 === 0) return shareOut(total / 100, Array(n).fill(1)).map((r) => r * 100);
  return shareOut(total, Array(n).fill(1));
}
