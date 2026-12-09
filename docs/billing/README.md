# Bills for the chartered accountant to check

[sample-bills.csv](sample-bills.csv) has 200 bills worked out by the till's own calculation
(`packages/domain/src/tax.ts`). Each row is one dish; the first row of a bill also carries the
bill's totals. Please work the totals out independently, in a spreadsheet or by hand, and
note any bill where you get a different paisa.

How the till calculates, in this order (design document 04, section 4.9):

1. Line amount = quantity × unit price.
2. A bill discount is shared across the lines in proportion to their amounts. The paise left
   over go to the lines with the largest remainders, ties to the earlier line.
3. Taxable value per tax group = the sum of its lines after discount. When the menu price
   includes tax, each tax = inclusive amount × rate ÷ (100% + total rate), and the taxable
   value is what remains.
4. Each tax component of each group is rounded to the paisa, halves up.
5. The bill total is rounded to the rupee; the difference is shown as "Round off".

A bill of supply (composition scheme) shows no tax. Liquor carries state VAT, not GST.

Questions for the accountant:

- Is rounding per tax group and component (step 4) acceptable, or should tax be rounded once
  per bill?
- Is sharing a fixed-rupee discount across all lines acceptable when lines have different
  rates?
- How long must bills and credit notes be kept?

To make the file again: `node packages/domain/src/sample-bills.ts docs/billing/sample-bills.csv`.
A test fails if the file and the calculation ever disagree.
