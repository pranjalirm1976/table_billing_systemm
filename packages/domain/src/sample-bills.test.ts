import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { sampleBills } from './sample-bills.ts';

it('the bills sent to the accountant are the ones the till calculates today', () => {
  // Git stores the file with LF line ends (.gitattributes); the generator writes CRLF for Excel.
  const lines = (text: string) => text.replaceAll('\r\n', '\n');
  const file = lines(readFileSync(new URL('../../../docs/billing/sample-bills.csv', import.meta.url), 'utf8'));
  expect(lines(sampleBills())).toBe(file);
  expect(file.split('\n').filter((row) => /^\d+,Tax invoice|^\d+,Bill of supply/.test(row))).toHaveLength(200);
});
