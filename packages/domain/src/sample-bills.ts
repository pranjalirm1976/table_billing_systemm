// Writes 200 sample bills as a spreadsheet file for the chartered accountant: every line with
// its price, quantity, tax rate and discount, and every total our calculation produced. They
// work the totals out on their own and compare. Same seed, same bills, every time.
//
//   node packages/domain/src/sample-bills.ts docs/billing/sample-bills.csv
import { writeFileSync } from 'node:fs';
import { type BillLineInput, calculateBill, type Discount, type DocumentType } from './tax.ts';

const GROUPS = [
  {
    id: 'Restaurant 5%',
    rates: [
      { component: 'cgst' as const, rate_bps: 250 },
      { component: 'sgst' as const, rate_bps: 250 },
    ],
  },
  {
    id: 'Hotel 18%',
    rates: [
      { component: 'cgst' as const, rate_bps: 900 },
      { component: 'sgst' as const, rate_bps: 900 },
    ],
  },
  { id: 'Liquor VAT 20%', rates: [{ component: 'vat' as const, rate_bps: 2000 }] },
];
const DISHES = [
  'Paneer Tikka',
  'Dal Makhani',
  'Butter Naan',
  'Jeera Rice',
  'Veg Biryani',
  'Masala Dosa',
  'Lassi',
  'Beer',
];

function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const rupees = (paise: number) => (paise / 100).toFixed(2);
const cell = (value: string | number) => {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export function sampleBills(count = 200, seed = 20261209) {
  const next = random(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)] as T;
  const rows: (string | number)[][] = [
    [
      'Bill',
      'Document',
      'Line',
      'Dish',
      'Quantity',
      'Unit price',
      'Price includes tax',
      'Tax group',
      'Bill discount',
      'Line amount',
      'Line discount',
      'Line taxable value',
      'Bill items',
      'Bill discount amount',
      'Bill taxable value',
      'CGST',
      'SGST',
      'VAT',
      'Round off',
      'Bill total',
    ],
  ];
  for (let b = 1; b <= count; b++) {
    const inclusive = next() < 0.25; // a restaurant's menu either includes tax or not
    const lines: (BillLineInput & { dish: string })[] = Array.from({ length: 1 + Math.floor(next() * 6) }, (_, i) => {
      const dish = pick(DISHES);
      return {
        id: `${b}.${i + 1}`,
        dish,
        quantity: 1 + Math.floor(next() * 4),
        unit_price_paise: (5 + Math.floor(next() * 120)) * 500 + pick([0, 0, 0, 50, 99]),
        price_includes_tax: inclusive,
        tax_group_id: dish === 'Beer' ? 'Liquor VAT 20%' : pick(['Restaurant 5%', 'Restaurant 5%', 'Hotel 18%', null]),
      };
    });
    const discount = pick<Discount | null>([
      null,
      null,
      { kind: 'percent', value: pick([500, 1000, 1500]) },
      { kind: 'fixed', value: pick([5000, 10000, 2500]) },
    ]);
    const docType = pick<DocumentType>(['tax_invoice', 'tax_invoice', 'tax_invoice', 'bill_of_supply']);
    const totals = calculateBill({ lines, groups: GROUPS, discount, docType });
    const tax = (component: string) =>
      totals.taxes.filter((t) => t.component === component).reduce((a, t) => a + t.amount_paise, 0);
    totals.lines.forEach((line, i) => {
      const first = i === 0;
      rows.push([
        b,
        first ? (docType === 'tax_invoice' ? 'Tax invoice' : 'Bill of supply') : '',
        i + 1,
        lines[i]?.dish ?? '',
        line.quantity,
        rupees(line.unit_price_paise),
        line.price_includes_tax ? 'yes' : 'no',
        line.tax_group_id ?? 'No tax',
        first && discount ? (discount.kind === 'percent' ? `${discount.value / 100}%` : rupees(discount.value)) : '',
        rupees(line.gross_paise),
        rupees(line.discount_paise),
        rupees(line.taxable_paise),
        first ? rupees(totals.items_paise) : '',
        first ? rupees(totals.discount_paise) : '',
        first ? rupees(totals.taxable_paise) : '',
        first ? rupees(tax('cgst')) : '',
        first ? rupees(tax('sgst')) : '',
        first ? rupees(tax('vat')) : '',
        first ? rupees(totals.round_off_paise) : '',
        first ? rupees(totals.total_paise) : '',
      ]);
    });
  }
  return `${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

if (process.argv[1]?.endsWith('sample-bills.ts')) {
  const out = process.argv[2];
  if (!out) throw new Error('Give the file to write');
  writeFileSync(out, sampleBills());
  console.log(`Wrote 200 bills to ${out}`);
}
