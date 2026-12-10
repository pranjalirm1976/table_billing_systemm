// A cashier's day: open the drawer, bill three tables three ways, and close a drawer that
// matches to the paisa. Paid in cash in four taps from the floor.
import { randomUUID } from 'node:crypto';
import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';
import { category, dish } from '../apps/api/test/shapes.ts';
import { connectPhone, enterPin, finishSignUp, open, POS, picture, startSignUp } from './helpers.ts';

const api = (page: Page) => ({
  async post(path: string, data: object) {
    const headers = { origin: POS, 'idempotency-key': randomUUID() };
    const response = await page.request.post(`${POS}/v1${path}`, { data, headers });
    expect(response.ok(), await response.text()).toBe(true);
    // biome-ignore lint/suspicious/noExplicitAny: test code reads many shapes
    return (await response.json().catch(() => ({}))) as any;
  },
  async send(method: 'put' | 'patch', path: string, data: object) {
    const response = await page.request[method](`${POS}/v1${path}`, { data, headers: { origin: POS } });
    expect(response.ok(), await response.text()).toBe(true);
  },
  // biome-ignore lint/suspicious/noExplicitAny: test code reads many shapes
  get: async (path: string): Promise<any> => (await page.request.get(`${POS}/v1${path}`)).json(),
});

/** A GST-registered restaurant with 5% GST, three tables, a cashier and a manager. */
async function restaurant(browser: Browser) {
  const email = `owner-${randomUUID().slice(0, 8)}@example.test`;
  const owner = await open(browser, POS);
  await startSignUp(owner, 'Spice Garden', email);
  await finishSignUp(owner, email);
  const call = api(owner);
  const me = await call.get('/auth/me');
  const branchId: string = me.branches[0].id;
  const { tax_registrations } = await call.get('/tax-registrations');
  await call.send('put', `/tax-registrations/${tax_registrations[0].id}`, {
    scheme: 'regular',
    gstin: '27AAPFU0939F1ZV',
    legal_name: 'Spice Garden Foods LLP',
    state_code: '27',
  });
  await call.send('patch', `/branches/${branchId}`, { upi_vpa: 'spicegarden@okaxis' });
  const food = await call.post('/tax-groups', {
    name: 'Restaurant service',
    hsn_sac: '996331',
    rate: { kind: 'gst', rate_bps: 500, effective_from: '2026-01-01' },
  });
  const mains = await call.post('/menu/categories', category('Mains'));
  for (const [name, rupees] of [
    ['Paneer Tikka', 280],
    ['Dal Makhani', 360],
    ['Butter Naan', 60],
  ] as const) {
    await call.post(
      '/menu/items',
      dish(mains.id, name, {
        tax_group_id: food.tax_group.id,
        variants: [{ name: 'Regular', price_paise: rupees * 100 }],
      }),
    );
  }
  await call.post('/tables', { branch_id: branchId, area_id: null, seats: 4, labels: ['1', '2', '3'] });
  const { roles } = await call.get('/roles');
  const role = (key: string) => roles.find((r: { key: string }) => r.key === key).id;
  for (const [display_name, key, pin] of [
    ['Asha', 'cashier', '2580'],
    ['Meera', 'manager', '5937'],
  ]) {
    await call.post('/staff', { display_name, role_id: role(key as string), branch_ids: [branchId], pin });
  }
  return { owner, call, branchId };
}

test('a cashier bills, takes cash, UPI and a discount, and the drawer matches', async ({ browser }) => {
  const { owner, call, branchId } = await restaurant(browser);
  const errors: string[] = [];
  const till = await connectPhone(browser, owner, 'Counter', 'pos', POS, { width: 1280, height: 800 });
  till.on('pageerror', (error) => errors.push(error.message));
  await enterPin(till, 'Asha', '2580');

  const menu = await call.get(`/menu?branch_id=${branchId}`);
  const variant = (name: string) => menu.dishes.find((d: { name: string }) => d.name === name).variants[0].id;
  const floor = async () => (await call.get(`/branches/${branchId}/floor`)).tables;
  const order = async (label: string, dishes: [string, number][]) => {
    const table = (await floor()).find((t: { label: string }) => t.label === label);
    await api(till).post('/orders', {
      client_request_id: randomUUID(),
      table_id: table.id,
      session_id: null,
      guest_count: null,
      items: dishes.map(([name, quantity]) => ({
        variant_id: variant(name),
        quantity,
        option_ids: [],
        instructions: null,
      })),
      taken_seconds_ago: 0,
      taken_by: null,
    });
  };
  const isFree = (label: string) =>
    expect
      .poll(async () => (await floor()).find((t: { label: string }) => t.label === label).session ?? null)
      .toBeNull();

  // ── The drawer opens with a counted float ──
  await till.getByRole('link', { name: 'Cash', exact: true }).click();
  await picture(till, '90-drawer-closed');
  await till.getByLabel('Cash in the drawer now (₹)').fill('1000');
  await till.getByRole('button', { name: 'Open the drawer' }).click();
  await expect(till.getByRole('heading', { name: /^Open since/ })).toBeVisible();
  await till.getByRole('link', { name: 'Floor', exact: true }).click();

  // ── Table 1: from the floor to paid in cash in four taps ──
  // Dal 360 + 2 × Naan 60 = 480, CGST 2.5% 12, SGST 2.5% 12: 504.
  await order('1', [
    ['Dal Makhani', 1],
    ['Butter Naan', 2],
  ]);
  let taps = 0;
  const tap = async (target: Locator) => {
    taps++;
    await target.click();
  };
  await tap(till.getByRole('button', { name: /^Table 1, Seated/ }));
  const billButton = till.getByRole('button', { name: 'Bill ₹504' });
  await expect(billButton).toBeVisible();
  await picture(till, '91-table-bill-button');
  await tap(billButton);
  await expect(till.getByRole('article', { name: /^Bill A1\/\d{4}\/000001$/ })).toBeVisible();
  await tap(till.getByRole('button', { name: 'Cash', exact: true }));
  await picture(till, '92-cash');
  await tap(till.getByRole('button', { name: '₹504 exact' }));
  expect(taps).toBeLessThanOrEqual(4);
  await isFree('1');

  // ── Table 2: 10% off is above a cashier's 5%, so Meera confirms; paid by UPI ──
  // 2 × Paneer 280 = 560, less 56 = 504, GST 12.60 + 12.60 = 529.20, rounded 529.
  await order('2', [['Paneer Tikka', 2]]);
  await till.getByRole('link', { name: 'Floor', exact: true }).click();
  await till.getByRole('button', { name: /^Table 2, Seated/ }).click();
  await till.getByRole('button', { name: 'Discount, split or GSTIN' }).click();
  const dialog = till.getByRole('dialog');
  await dialog.getByRole('button', { name: '10%' }).click();
  await dialog.getByLabel('Reason for the discount').fill('Regular guest');
  await dialog.getByRole('button', { name: 'Issue bill ₹529' }).click();
  await expect(dialog.getByText('Your limit is 5%.', { exact: false }).first()).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Asha', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Meera', exact: true }).click();
  await dialog.getByLabel('Manager’s PIN').fill('5937');
  await picture(till, '93-discount-pin');
  await dialog.getByRole('button', { name: 'Issue bill ₹529' }).click();
  await expect(dialog).toBeHidden();
  const bill2 = till.getByRole('article', { name: /000002$/ });
  await expect(bill2).toContainText('₹529');
  await bill2.getByRole('button', { name: 'UPI', exact: true }).click();
  await expect(bill2.getByRole('img')).toBeVisible();
  await expect(bill2.getByText('spicegarden@okaxis, ₹529')).toBeVisible();
  await picture(till, '94-upi-qr');
  await bill2.getByLabel('UPI reference, if you like').fill('412345678901');
  await bill2.getByRole('button', { name: '₹529 received by UPI' }).click();
  await isFree('2');

  // ── Table 3: ₹500 for a ₹378 bill, change ₹122 ──
  await order('3', [['Dal Makhani', 1]]);
  await till.getByRole('link', { name: 'Floor', exact: true }).click();
  await till.getByRole('button', { name: /^Table 3, Seated/ }).click();
  await till.getByRole('button', { name: 'Bill ₹378' }).click();
  await till.getByRole('button', { name: 'Cash', exact: true }).click();
  await till.getByRole('button', { name: '₹500', exact: true }).click();
  await expect(till.getByRole('alert')).toHaveText(/Give ₹122 change/);
  await isFree('3');
  await picture(till, '95-change');
  await till.getByRole('button', { name: 'Done' }).click();
  await expect(till.getByRole('alert')).toHaveCount(0);

  // ── A naan from table 1 comes back: found by its number, ₹63 handed back from the drawer ──
  await till.getByRole('link', { name: 'Bills', exact: true }).click();
  await till.getByLabel('Bill number').fill('1');
  const found = till.getByRole('article', { name: /000001$/ });
  await expect(found).toContainText('₹504');
  await found.getByRole('button', { name: 'Give dishes back' }).click();
  const back = till.getByRole('dialog');
  await back.getByRole('button', { name: 'One Butter Naan more' }).click();
  await expect(back.getByRole('button', { name: 'Give back ₹63' })).toBeVisible();
  await back.getByLabel('Why?').fill('Naan was burnt');
  await back.getByLabel('Hand back by Cash, from this till’s drawer').check();
  await back.getByRole('button', { name: 'Give back ₹63' }).click();
  await back.getByRole('button', { name: 'Meera', exact: true }).click();
  await back.getByLabel('Manager’s PIN').fill('5937');
  await picture(till, '97-credit-note');
  await back.getByRole('button', { name: 'Give back ₹63' }).click();
  await expect(back).toBeHidden();
  await expect(found.getByRole('list', { name: 'Credit notes' })).toContainText(/C1\/\d{4}\/000001/);
  await expect(found).toContainText('Handed back by Asha');
  await picture(till, '98-bill-credited');

  // ── The drawer: 1000 + 504 + 378 - 63 = 1819, counted before the till says so ──
  await till.getByRole('link', { name: 'Cash', exact: true }).click();
  await expect(till.getByText('1,819')).toHaveCount(0);
  await till.getByLabel('Cash counted (₹)').fill('1819');
  await till.getByRole('button', { name: 'Close the drawer' }).click();
  await expect(till.getByRole('region', { name: 'Drawer closed' }).getByRole('status')).toHaveText(
    'The drawer matches',
  );
  await expect(till.getByRole('region', { name: 'Drawer closed' })).toContainText('₹1,819');
  await picture(till, '96-drawer-matches');

  // ── The owner's evening: the dashboard, the reports and a spreadsheet tell the same day ──
  await owner.getByRole('link', { name: 'Today', exact: true }).click();
  const today = owner.getByRole('region', { name: /^Today,/ });
  await expect(today.getByRole('paragraph').first()).toHaveText('₹1,411'); // 504 + 529 + 378
  const leaking = owner.getByRole('region', { name: 'Where money may leak today' });
  await expect(leaking.getByRole('definition').nth(1)).toHaveText('₹56');
  await expect(leaking.getByRole('definition').nth(4)).toHaveText('₹63');
  await picture(owner, '99-dashboard');
  await owner.getByRole('link', { name: 'Reports', exact: true }).click();
  const byDay = owner.getByRole('region', { name: 'By day' });
  await expect(byDay.getByRole('row').last()).toContainText('₹1,411');
  await expect(byDay.getByRole('row').last()).toContainText('₹1,348'); // less the credit note
  await picture(owner, '100-report-sales');
  await owner.getByRole('button', { name: 'Leakage' }).click();
  await expect(owner.getByRole('region', { name: 'Credit notes' })).toContainText('Naan was burnt');
  const download = owner.waitForEvent('download');
  await owner.getByRole('link', { name: 'Download spreadsheet' }).click();
  const file = await (await download).path();
  const csv = (await import('node:fs')).readFileSync(file, 'utf8');
  expect(csv).toContain('Naan was burnt');
  await picture(owner, '101-report-leakage');

  expect(errors).toEqual([]);
});

test('with a gateway, the bill turns paid by itself when the guest pays the QR', async ({ browser }) => {
  const { owner, call, branchId } = await restaurant(browser);
  const errors: string[] = [];
  owner.on('pageerror', (error) => errors.push(error.message));

  // ── The owner connects the gateway ──
  await owner.getByRole('link', { name: 'Settings', exact: true }).click();
  await owner.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: 'Payments' }).click();
  await owner.getByRole('button', { name: 'Connect a gateway' }).click();
  await owner.getByLabel('Gateway').selectOption('fake');
  await owner.getByLabel('Key id').fill('key_test_spice');
  await owner.getByLabel('Key secret').fill('a-secret-for-the-test');
  await owner.getByLabel('Webhook secret').fill('a-webhook-secret-for-the-test');
  await owner.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(owner.getByLabel(/Webhook address/)).toHaveValue(/\/v1\/webhooks\/payments\/\w+$/);
  await picture(owner, '99-settings-gateway');

  const till = await connectPhone(browser, owner, 'Counter', 'pos', POS, { width: 1280, height: 800 });
  till.on('pageerror', (error) => errors.push(error.message));
  await enterPin(till, 'Asha', '2580');
  const menu = await call.get(`/menu?branch_id=${branchId}`);
  const table = (await call.get(`/branches/${branchId}/floor`)).tables.find((t: { label: string }) => t.label === '2');
  await api(till).post('/orders', {
    client_request_id: randomUUID(),
    table_id: table.id,
    session_id: null,
    guest_count: null,
    items: [{ variant_id: menu.dishes[0].variants[0].id, quantity: 1, option_ids: [], instructions: null }],
    taken_seconds_ago: 0,
    taken_by: null,
  });

  // ── Bill, UPI: the gateway's QR appears; the guest pays; nobody taps "received" ──
  await till.getByRole('button', { name: /^Table 2, Seated/ }).click();
  await till.getByRole('button', { name: /^Bill ₹/ }).click();
  await till.getByRole('button', { name: 'UPI', exact: true }).click();
  await expect(till.getByRole('status').filter({ hasText: 'The bill turns paid by itself' })).toBeVisible();
  await expect(till.getByRole('button', { name: /received by UPI/ })).toHaveCount(0);
  await picture(till, '9a-gateway-qr');
  await api(till).post('/dev/fake-gateway/latest/pay', {});
  // The live update frees the table on the till's screen; nobody tapped anything.
  await expect(till.getByText('Free, 4 seats')).toBeVisible({ timeout: 5000 });
  const bills = await call.get(`/bills?branch_id=${branchId}`);
  expect(bills.bills[0].payments[0]).toMatchObject({ verification: 'gateway', status: 'succeeded' });
  expect(errors).toEqual([]);
});
