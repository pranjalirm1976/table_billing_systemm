import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { sampleBills } from './sample-bills.ts';

it('the bills sent to the accountant are the ones the till calculates today', () => {
  const file = readFileSync(new URL('../../../docs/billing/sample-bills.csv', import.meta.url), 'utf8');
  expect(sampleBills()).toBe(file);
  expect(file.split('\r\n').filter((row) => /^\d+,Tax invoice|^\d+,Bill of supply/.test(row))).toHaveLength(200);
});
