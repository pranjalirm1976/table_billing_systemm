// A credit note gives back part or all of an issued bill: the dishes, their share of the
// discount, and their tax. Every amount is worked out from the running total of what has been
// credited so far, so the credit notes of a bill add up to that bill to the paisa when the
// last dish is given back, however many notes it took.
import { divRound, type TaxComponent } from './tax.ts';

export type CreditableItem = {
  id: string;
  quantity: number;
  taxable_paise: number;
  tax_group_id: string | null;
  /** Given back on earlier credit notes. */
  credited_quantity: number;
  credited_taxable_paise: number;
};

export type CreditableTax = {
  tax_group_id: string;
  component: TaxComponent;
  rate_bps: number;
  taxable_paise: number;
  amount_paise: number;
  credited_paise: number;
};

export type CreditNoteTotals = {
  items: { bill_item_id: string; quantity: number; taxable_paise: number }[];
  taxes: {
    tax_group_id: string;
    component: TaxComponent;
    rate_bps: number;
    taxable_paise: number;
    amount_paise: number;
  }[];
  taxable_paise: number;
  tax_paise: number;
  round_off_paise: number;
  total_paise: number;
};

export class CreditProblem extends Error {
  readonly code: 'NOTHING_TO_CREDIT' | 'CREDIT_TOO_MANY' | 'NOT_ON_BILL';
  readonly itemId: string | undefined;
  constructor(code: CreditProblem['code'], itemId?: string) {
    super(code);
    this.code = code;
    this.itemId = itemId;
  }
}

/** Taxable value given back on all notes, this one included, for one dish. */
const creditedUpTo = (item: CreditableItem, quantity: number) =>
  quantity === item.quantity ? item.taxable_paise : divRound(item.taxable_paise * quantity, item.quantity);

export function creditNote({
  items,
  taxes,
  roundOffPaise,
  creditedRoundOffPaise,
  billTotalPaise,
  creditedTotalPaise,
  take,
}: {
  items: CreditableItem[];
  taxes: CreditableTax[];
  /** The bill's round-off. It goes back only with the last dish. */
  roundOffPaise: number;
  creditedRoundOffPaise: number;
  billTotalPaise: number;
  creditedTotalPaise: number;
  take: { bill_item_id: string; quantity: number }[];
}): CreditNoteTotals {
  const wanted = new Map<string, number>();
  for (const t of take) {
    if (!items.some((i) => i.id === t.bill_item_id)) throw new CreditProblem('NOT_ON_BILL', t.bill_item_id);
    wanted.set(t.bill_item_id, (wanted.get(t.bill_item_id) ?? 0) + t.quantity);
  }

  const after = new Map<string, number>(); // taxable credited on all notes once this one is issued
  const lines: CreditNoteTotals['items'] = [];
  for (const item of items) {
    const quantity = wanted.get(item.id) ?? 0;
    if (item.credited_quantity + quantity > item.quantity) throw new CreditProblem('CREDIT_TOO_MANY', item.id);
    const total = quantity ? creditedUpTo(item, item.credited_quantity + quantity) : item.credited_taxable_paise;
    after.set(item.id, total);
    if (quantity) lines.push({ bill_item_id: item.id, quantity, taxable_paise: total - item.credited_taxable_paise });
  }
  if (!lines.length) throw new CreditProblem('NOTHING_TO_CREDIT');

  const credit: CreditNoteTotals['taxes'] = [];
  for (const tax of taxes) {
    const own = items.filter((i) => i.tax_group_id === tax.tax_group_id);
    const base = own.reduce((a, i) => a + i.taxable_paise, 0);
    const given = own.reduce((a, i) => a + (after.get(i.id) ?? 0), 0);
    const before = own.reduce((a, i) => a + i.credited_taxable_paise, 0);
    if (given === before) continue; // nothing of this group on this note
    const upTo = given === base ? tax.amount_paise : base ? divRound(tax.amount_paise * given, base) : 0;
    credit.push({
      tax_group_id: tax.tax_group_id,
      component: tax.component,
      rate_bps: tax.rate_bps,
      taxable_paise: given - before,
      amount_paise: upTo - tax.credited_paise,
    });
  }

  const everything = items.every((i) => i.credited_quantity + (wanted.get(i.id) ?? 0) === i.quantity);
  const taxable = lines.reduce((a, l) => a + l.taxable_paise, 0);
  const tax = credit.reduce((a, t) => a + t.amount_paise, 0);
  // A bill rounded down can leave less than its dishes are worth: the notes never give back
  // more than the bill, so a note that would takes a little of the bill's round-off with it.
  const roundOff = everything
    ? roundOffPaise - creditedRoundOffPaise
    : Math.min(0, billTotalPaise - creditedTotalPaise - (taxable + tax));
  const total = taxable + tax + roundOff;
  if (total <= 0) throw new CreditProblem('NOTHING_TO_CREDIT');
  return {
    items: lines,
    taxes: credit,
    taxable_paise: taxable,
    tax_paise: tax,
    round_off_paise: roundOff,
    total_paise: total,
  };
}
