// Phase 8: the main screens pass an automated accessibility check (WCAG 2.1 A and AA).
// It finds about a third of real problems; the rest need a person with a screen reader.
import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { finishSignUp, open, POS, picture, startSignUp } from './helpers.ts';

const ADMIN = 'http://localhost:5174';

async function check(page: Page, screen: string) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const serious = result.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${screen}: ${v.id} (${v.impact}) ${v.help}, at ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`);
  expect(serious, serious.join('\n')).toEqual([]);
}

test('the main screens have no serious accessibility problems', async ({ browser }) => {
  test.setTimeout(180_000);
  const run = randomUUID().slice(0, 8);
  const owner = await open(browser, POS);
  await expect(owner.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await check(owner, 'log in');

  await startSignUp(owner, `Axe ${run}`, `owner-${run}@example.test`);
  await finishSignUp(owner, `owner-${run}@example.test`);
  await check(owner, 'floor with checklist');
  await picture(owner, '17-first-steps');

  await owner.goto(`${POS}/setup`);
  await owner.getByRole('button', { name: 'Add the sample menu and tables' }).click();
  await expect(owner.getByText('The sample menu and tables are in.')).toBeVisible();
  await check(owner, 'checklist');
  await picture(owner, '18-setup');

  const screens: [string, string, string][] = [
    ['/', 'floor', 'S1'],
    ['/menu', 'menu', 'Paneer Tikka'],
    ['/staff', 'staff', 'Add person'],
    ['/bills', 'bills', 'Bills'],
    ['/dashboard', 'today', 'Needs attention now'],
    ['/reports', 'reports', 'Download spreadsheet'],
    ['/settings', 'settings', 'Download all your data'],
    ['/settings/tables', 'table settings', 'Tables'],
    ['/settings/taxes', 'tax settings', 'Taxes'],
    ['/settings/plan', 'plan', 'Your plan'],
    ['/help', 'help', 'Taking an order'],
  ];
  for (const [path, name, text] of screens) {
    await owner.goto(`${POS}${path}`);
    await expect(owner.getByText(text, { exact: false }).first()).toBeVisible();
    await check(owner, name);
    if (name === 'help') await picture(owner, '19-help');
  }

  // Seating a table.
  await owner.goto(POS);
  await owner.getByRole('button', { name: /^Table S1,/ }).click();
  await check(owner, 'seating a table');

  const admin = await open(browser, ADMIN);
  await expect(admin.getByRole('button', { name: 'Log in' })).toBeVisible();
  await check(admin, 'Super Admin log in');
});
