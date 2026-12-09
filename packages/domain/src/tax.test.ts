import { describe, expect, it } from 'vitest';
import { type BillLineInput, calculateBill, type Discount, type DocumentType, shareOut, splitEqually } from './tax.ts';

const FOOD = {
  id: 'food',
  rates: [
    { component: 'cgst' as const, rate_bps: 250 },
    { component: 'sgst' as const, rate_bps: 250 },
  ],
};
const HOTEL = {
  id: 'hotel',
  rates: [
    { component: 'cgst' as const, rate_bps: 900 },
    { component: 'sgst' as const, rate_bps: 900 },
  ],
};
const LIQUOR = { id: 'liquor', rates: [{ component: 'vat' as const, rate_bps: 2000 }] };
const GROUPS = [FOOD, HOTEL, LIQUOR];

let n = 0;
const line = (rupees: number, quantity = 1, more: Partial<BillLineInput> = {}): BillLineInput => ({
  id: `l${n++}`,
  quantity,
  unit_price_paise: Math.round(rupees * 100),
  price_includes_tax: false,
  tax_group_id: 'food',
  ...more,
});
const bill = (lines: BillLineInput[], discount: Discount | null = null, docType: DocumentType = 'tax_invoice') =>
  calculateBill({ lines, groups: GROUPS, discount, docType });

describe('bills worked out by hand', () => {
  it('matches the example in the design: ₹920 less 10%, 5% GST, ₹869', () => {
    const b = bill([line(280, 2), line(360)], { kind: 'percent', value: 1000 });
    expect(b).toMatchObject({
      items_paise: 92000,
      discount_paise: 9200,
      taxable_paise: 82800,
      tax_paise: 4140,
      round_off_paise: -40,
      total_paise: 86900,
    });
    expect(b.taxes.map((t) => [t.component, t.taxable_paise, t.amount_paise])).toEqual([
      ['cgst', 82800, 2070],
      ['sgst', 82800, 2070],
    ]);
  });

  it('charges the menu price when it includes tax: ₹105 is ₹100 and 2 × ₹2.50', () => {
    const b = bill([line(105, 1, { price_includes_tax: true })]);
    expect(b).toMatchObject({ taxable_paise: 10000, tax_paise: 500, round_off_paise: 0, total_paise: 10500 });
  });

  it('keeps an odd inclusive price whole: ₹280 is ₹266.66 and 2 × ₹6.67', () => {
    const b = bill([line(280, 1, { price_includes_tax: true })]);
    expect(b.taxes.map((t) => t.amount_paise)).toEqual([667, 667]);
    expect(b).toMatchObject({ taxable_paise: 26666, tax_paise: 1334, total_paise: 28000, round_off_paise: 0 });
  });

  it('shows no tax on a bill of supply or a receipt, whatever the dishes carry', () => {
    for (const docType of ['bill_of_supply', 'receipt'] as const) {
      const b = bill([line(280), line(105, 1, { price_includes_tax: true })], null, docType);
      expect(b).toMatchObject({ taxes: [], tax_paise: 0, taxable_paise: 38500, total_paise: 38500 });
    }
  });

  it('taxes food and liquor separately, each at its own rate', () => {
    // Food ₹450: 2 × ₹11.25. Liquor ₹300: VAT 20% ₹60. ₹832.50 rounds up to ₹833.
    const b = bill([line(450), line(300, 1, { tax_group_id: 'liquor' })]);
    expect(b.taxes.map((t) => [t.tax_group_id, t.component, t.taxable_paise, t.amount_paise])).toEqual([
      ['food', 'cgst', 45000, 1125],
      ['food', 'sgst', 45000, 1125],
      ['liquor', 'vat', 30000, 6000],
    ]);
    expect(b).toMatchObject({ tax_paise: 8250, round_off_paise: 50, total_paise: 83300 });
  });

  it('shares a fixed discount in proportion, and the leftover paisa goes to the largest remainder', () => {
    const b = bill([line(300), line(200), line(100)], { kind: 'fixed', value: 10000 });
    expect(b.lines.map((l) => l.discount_paise)).toEqual([5000, 3333, 1667]);
    expect(b.discount_paise).toBe(10000);
  });

  it('never discounts more than the dishes', () => {
    const b = bill([line(100)], { kind: 'fixed', value: 50000 });
    expect(b).toMatchObject({ discount_paise: 10000, taxable_paise: 0, tax_paise: 0, total_paise: 0 });
    expect(bill([line(100)], { kind: 'percent', value: 10000 }).total_paise).toBe(0);
  });

  it('adds no tax to a dish without a tax group', () => {
    const b = bill([line(250, 1, { tax_group_id: null }), line(100)]);
    expect(b).toMatchObject({ taxable_paise: 35000, tax_paise: 500, total_paise: 35500 });
  });

  it('rounds half a rupee up and less down', () => {
    // ₹99 at 18%: ₹17.82 tax, ₹116.82 → ₹117 (+18 paise).
    expect(bill([line(99, 1, { tax_group_id: 'hotel' })])).toMatchObject({
      tax_paise: 1782,
      round_off_paise: 18,
      total_paise: 11700,
    });
    // ₹10.10 at 5%: 2 × 25.25 → 25 paise each, ₹10.60 → ₹11 (+40 paise).
    expect(bill([line(10.1)])).toMatchObject({ tax_paise: 50, round_off_paise: 40, total_paise: 1100 });
    // ₹19 at 5%: 2 × 47.5 → 48 each, ₹19.96 → ₹20.
    expect(bill([line(19)])).toMatchObject({ tax_paise: 96, total_paise: 2000 });
  });

  it('rounds tax per group and component, not per dish', () => {
    // Three ₹9.90 dishes: per dish 24.75 → 25 each would make 75 per component; on ₹29.70 it is 74.25 → 74.
    const b = bill([line(9.9), line(9.9), line(9.9)]);
    expect(b.taxes.map((t) => t.amount_paise)).toEqual([74, 74]);
  });

  it('takes the discount before tax, also on inclusive prices', () => {
    // ₹210 inclusive less 10% = ₹189: tax 2 × ₹4.50, taxable ₹180.
    const b = bill([line(210, 1, { price_includes_tax: true })], { kind: 'percent', value: 1000 });
    expect(b).toMatchObject({ discount_paise: 2100, taxable_paise: 18000, tax_paise: 900, total_paise: 18900 });
  });

  it('is empty for an empty bill', () => {
    expect(bill([])).toMatchObject({ items_paise: 0, total_paise: 0, round_off_paise: 0, taxes: [] });
  });
});

describe('shares', () => {
  it('adds up exactly and favours earlier lines on ties', () => {
    expect(shareOut(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(shareOut(0, [5, 5])).toEqual([0, 0]);
    expect(shareOut(7, [0, 0])).toEqual([0, 0]);
  });
  it('splits equally in whole rupees where it can', () => {
    expect(splitEqually(86900, 3)).toEqual([29000, 29000, 28900]);
    expect(splitEqually(1050, 4)).toEqual([263, 263, 262, 262]);
    expect(splitEqually(500, 1)).toEqual([500]);
  });
});

// ── A second calculation, written apart from the first, in exact fractions ────────

type Frac = { n: bigint; d: bigint };
const half = (f: Frac) => (2n * f.n + f.d) / (2n * f.d); // nearest integer, halves up, for f ≥ 0

function reference(lines: BillLineInput[], discount: Discount | null, docType: DocumentType) {
  const gross = lines.map((l) => BigInt(l.quantity) * BigInt(l.unit_price_paise));
  const items = gross.reduce((a, b) => a + b, 0n);
  let off = 0n;
  if (discount?.kind === 'percent') off = half({ n: items * BigInt(discount.value), d: 10000n });
  if (discount?.kind === 'fixed') off = BigInt(discount.value) < items ? BigInt(discount.value) : items;
  // Largest remainder, written as: give each line its floor, then hand out paise one by one.
  const share = (total: bigint, weights: bigint[]) => {
    const w = weights.reduce((a, b) => a + b, 0n);
    if (w === 0n) return weights.map(() => 0n);
    const base = weights.map((x) => (total * x) / w);
    const rest = weights.map((x, i) => ({ i, r: (total * x) % w }));
    rest.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
    let left = total - base.reduce((a, b) => a + b, 0n);
    for (const { i } of rest) if (left-- > 0n) base[i] = (base[i] ?? 0n) + 1n;
    return base;
  };
  const net = share(off, gross).map((d, i) => (gross[i] ?? 0n) - d);
  let taxable = net.reduce((a, b) => a + b, 0n);
  let tax = 0n;
  if (docType === 'tax_invoice') {
    for (const g of GROUPS) {
      const rate = g.rates.reduce((a, r) => a + BigInt(r.rate_bps), 0n);
      const outside = lines.reduce(
        (a, l, i) => (l.tax_group_id === g.id && !l.price_includes_tax ? a + (net[i] ?? 0n) : a),
        0n,
      );
      const inside = lines.reduce(
        (a, l, i) => (l.tax_group_id === g.id && l.price_includes_tax ? a + (net[i] ?? 0n) : a),
        0n,
      );
      for (const r of g.rates) {
        const fromOutside = half({ n: outside * BigInt(r.rate_bps), d: 10000n });
        const fromInside = half({ n: inside * BigInt(r.rate_bps), d: 10000n + rate });
        tax += fromOutside + fromInside;
        taxable -= fromInside; // the tax inside a price is not taxable value
      }
    }
  }
  const exact = taxable + tax;
  const total = half({ n: exact, d: 100n }) * 100n;
  return { items: Number(items), off: Number(off), taxable: Number(taxable), tax: Number(tax), total: Number(total) };
}

/** A small, repeatable random source, so a failure can be run again. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('300 random bills against the second calculation', () => {
  const next = random(20261209);
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)] as T;
  for (let k = 0; k < 300; k++) {
    const lines = Array.from({ length: 1 + Math.floor(next() * 12) }, () =>
      line(Math.floor(next() * 120000) / 100, 1 + Math.floor(next() * 6), {
        price_includes_tax: next() < 0.35,
        tax_group_id: pick(['food', 'food', 'food', 'hotel', 'liquor', null]),
      }),
    );
    const discount = pick<Discount | null>([
      null,
      null,
      { kind: 'percent', value: pick([500, 1000, 1250, 1500, 2000, 333]) },
      { kind: 'fixed', value: Math.floor(next() * 50000) + 1 },
    ]);
    const docType = pick<DocumentType>(['tax_invoice', 'tax_invoice', 'tax_invoice', 'bill_of_supply', 'receipt']);
    it(`bill ${k + 1}`, () => {
      const b = bill(lines, discount, docType);
      const r = reference(lines, discount, docType);
      expect([b.items_paise, b.discount_paise, b.taxable_paise, b.tax_paise, b.total_paise]).toEqual([
        r.items,
        r.off,
        r.taxable,
        r.tax,
        r.total,
      ]);
      // The parts always make the whole.
      expect(b.lines.reduce((a, l) => a + l.discount_paise, 0)).toBe(b.discount_paise);
      expect(b.lines.reduce((a, l) => a + l.taxable_paise, 0)).toBe(b.taxable_paise);
      expect(b.taxes.reduce((a, t) => a + t.amount_paise, 0)).toBe(b.tax_paise);
      expect(b.total_paise).toBe(b.taxable_paise + b.tax_paise + b.round_off_paise);
      expect(Math.abs(b.round_off_paise)).toBeLessThanOrEqual(50);
      expect(b.total_paise % 100).toBe(0);
      for (const l of b.lines) {
        expect(l.discount_paise).toBeGreaterThanOrEqual(0);
        expect(l.discount_paise).toBeLessThanOrEqual(l.gross_paise);
        expect(l.taxable_paise).toBeGreaterThanOrEqual(0);
      }
      if (docType !== 'tax_invoice') expect(b.tax_paise).toBe(0);
    });
  }
});
