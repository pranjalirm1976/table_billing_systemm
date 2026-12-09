import { describe, expect, it } from 'vitest';
import { type CreditableItem, type CreditableTax, CreditProblem, creditNote } from './credit.ts';
import { type BillLineInput, type BillTotals, calculateBill, type Discount } from './tax.ts';

const GROUPS = [
  {
    id: 'food',
    rates: [
      { component: 'cgst' as const, rate_bps: 250 },
      { component: 'sgst' as const, rate_bps: 250 },
    ],
  },
  {
    id: 'hotel',
    rates: [
      { component: 'cgst' as const, rate_bps: 900 },
      { component: 'sgst' as const, rate_bps: 900 },
    ],
  },
  { id: 'liquor', rates: [{ component: 'vat' as const, rate_bps: 2000 }] },
];

let n = 0;
const line = (paise: number, quantity = 1, more: Partial<BillLineInput> = {}): BillLineInput => ({
  id: `l${n++}`,
  quantity,
  unit_price_paise: paise,
  price_includes_tax: false,
  tax_group_id: 'food',
  ...more,
});

type Note = ReturnType<typeof creditNote>;

/** The bill as the database keeps it, with what earlier notes gave back. */
function creditable(bill: BillTotals, notes: Note[]) {
  const items: CreditableItem[] = bill.lines.map((l) => ({
    id: l.id,
    quantity: l.quantity,
    taxable_paise: l.taxable_paise,
    tax_group_id: l.tax_group_id,
    credited_quantity: sum(notes.flatMap((c) => c.items.filter((i) => i.bill_item_id === l.id)).map((i) => i.quantity)),
    credited_taxable_paise: sum(
      notes.flatMap((c) => c.items.filter((i) => i.bill_item_id === l.id)).map((i) => i.taxable_paise),
    ),
  }));
  const taxes: CreditableTax[] = bill.taxes.map((t) => ({
    ...t,
    credited_paise: sum(
      notes.flatMap((c) =>
        c.taxes
          .filter((x) => x.tax_group_id === t.tax_group_id && x.component === t.component)
          .map((x) => x.amount_paise),
      ),
    ),
  }));
  return {
    items,
    taxes,
    roundOffPaise: bill.round_off_paise,
    creditedRoundOffPaise: sum(notes.map((c) => c.round_off_paise)),
    billTotalPaise: bill.total_paise,
    creditedTotalPaise: sum(notes.map((c) => c.total_paise)),
  };
}
const sum = (values: number[]) => values.reduce((a, v) => a + v, 0);

describe('credit notes worked out by hand', () => {
  // The design's bill: 2 × Paneer 280 and Dal 360, 10% off, 5% GST: 869 after rounding off 0.40.
  const paneer = line(28000, 2);
  const dal = line(36000);
  const bill = calculateBill({
    lines: [paneer, dal],
    groups: GROUPS,
    discount: { kind: 'percent', value: 1000 },
    docType: 'tax_invoice',
  });

  it('gives back one paneer with its share of the discount and tax', () => {
    expect(bill.total_paise).toBe(86900);
    const note = creditNote({ ...creditable(bill, []), take: [{ bill_item_id: paneer.id, quantity: 1 }] });
    // 252.00 taxable; CGST and SGST 20.70 × 252 / 828 = 6.30 each.
    expect(note).toEqual({
      items: [{ bill_item_id: paneer.id, quantity: 1, taxable_paise: 25200 }],
      taxes: [
        { tax_group_id: 'food', component: 'cgst', rate_bps: 250, taxable_paise: 25200, amount_paise: 630 },
        { tax_group_id: 'food', component: 'sgst', rate_bps: 250, taxable_paise: 25200, amount_paise: 630 },
      ],
      taxable_paise: 25200,
      tax_paise: 1260,
      round_off_paise: 0,
      total_paise: 26460,
    });
  });

  it('the last note takes the rest and the round-off, and the notes make the bill', () => {
    const first = creditNote({ ...creditable(bill, []), take: [{ bill_item_id: paneer.id, quantity: 1 }] });
    const last = creditNote({
      ...creditable(bill, [first]),
      take: [
        { bill_item_id: paneer.id, quantity: 1 },
        { bill_item_id: dal.id, quantity: 1 },
      ],
    });
    // 576.00 + 14.40 + 14.40 - 0.40 = 604.40; 264.60 + 604.40 = 869.
    expect(last).toMatchObject({ taxable_paise: 57600, tax_paise: 2880, round_off_paise: -40, total_paise: 60440 });
    expect(first.total_paise + last.total_paise).toBe(bill.total_paise);
  });

  it('refuses more than was billed, dishes from elsewhere, and an empty note', () => {
    const all = creditable(bill, []);
    expect(() => creditNote({ ...all, take: [{ bill_item_id: paneer.id, quantity: 3 }] })).toThrow('CREDIT_TOO_MANY');
    expect(() => creditNote({ ...all, take: [{ bill_item_id: 'other', quantity: 1 }] })).toThrow('NOT_ON_BILL');
    expect(() => creditNote({ ...all, take: [] })).toThrow('NOTHING_TO_CREDIT');
    const first = creditNote({ ...all, take: [{ bill_item_id: dal.id, quantity: 1 }] });
    expect(() => creditNote({ ...creditable(bill, [first]), take: [{ bill_item_id: dal.id, quantity: 1 }] })).toThrow(
      'CREDIT_TOO_MANY',
    );
  });

  it('never gives back more than a bill that was rounded down', () => {
    // 100.00 + 0.30, 5% GST 5.02: 105.32, rounded to 105.
    const big = line(10000);
    const tiny = line(30);
    const small = calculateBill({ lines: [big, tiny], groups: GROUPS, discount: null, docType: 'tax_invoice' });
    expect(small).toMatchObject({ total_paise: 10500, round_off_paise: -32 });
    const first = creditNote({ ...creditable(small, []), take: [{ bill_item_id: big.id, quantity: 1 }] });
    expect(first.total_paise).toBeLessThanOrEqual(10500);
    expect(Math.abs(first.round_off_paise)).toBeLessThanOrEqual(50);
  });
});

/** A small, repeatable random source, so a failure can be run again. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('300 random bills given back in random pieces', () => {
  const next = random(20261210);
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)] as T;
  for (let k = 0; k < 300; k++) {
    const lines = Array.from({ length: 1 + Math.floor(next() * 8) }, () =>
      line(Math.floor(next() * 120000), 1 + Math.floor(next() * 5), {
        price_includes_tax: next() < 0.35,
        tax_group_id: pick(['food', 'food', 'hotel', 'liquor', null]),
      }),
    );
    const discount = pick<Discount | null>([null, { kind: 'percent', value: pick([500, 1000, 1500]) }]);
    const docType = pick(['tax_invoice', 'tax_invoice', 'bill_of_supply'] as const);
    it(`bill ${k + 1}`, () => {
      const bill = calculateBill({ lines, groups: GROUPS, discount, docType });
      // Every unit of every dish, shuffled, then cut into notes of one to four units.
      const units = bill.lines.flatMap((l) => Array.from({ length: l.quantity }, () => l.id));
      for (let i = units.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [units[i], units[j]] = [units[j] as string, units[i] as string];
      }
      const notes: Note[] = [];
      let carried: string[] = [];
      while (units.length) {
        const piece = [...carried, ...units.splice(0, 1 + Math.floor(next() * 4))];
        const take = [...new Set(piece)].map((id) => ({
          bill_item_id: id,
          quantity: piece.filter((x) => x === id).length,
        }));
        try {
          notes.push(creditNote({ ...creditable(bill, notes), take }));
          carried = [];
        } catch (problem) {
          // Dishes worth nothing on their own go back with the next ones.
          expect(problem).toBeInstanceOf(CreditProblem);
          expect((problem as CreditProblem).code).toBe('NOTHING_TO_CREDIT');
          carried = piece;
        }
      }
      // All the money is back, never more, and every note is a proper document.
      expect(sum(notes.map((c) => c.total_paise))).toBe(bill.total_paise);
      for (const c of notes) {
        expect(c.total_paise).toBeGreaterThan(0);
        expect(c.total_paise).toBe(c.taxable_paise + c.tax_paise + c.round_off_paise);
        expect(Math.abs(c.round_off_paise)).toBeLessThanOrEqual(50);
        expect(c.taxes.every((t) => t.amount_paise >= 0)).toBe(true);
        if (docType !== 'tax_invoice') expect(c.tax_paise).toBe(0);
      }
      if (!carried.length) {
        expect(sum(notes.map((c) => c.taxable_paise))).toBe(bill.taxable_paise);
        for (const t of bill.taxes) {
          const back = notes.flatMap((c) =>
            c.taxes.filter((x) => x.tax_group_id === t.tax_group_id && x.component === t.component),
          );
          expect(sum(back.map((x) => x.amount_paise))).toBe(t.amount_paise);
        }
      }
    });
  }
});
