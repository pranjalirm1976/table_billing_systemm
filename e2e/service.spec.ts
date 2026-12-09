// A waiter at work: an order in six taps, a dish taken back, a party moved and joined,
// and orders that wait on the phone while the Wi-Fi is gone.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';
import pg from 'pg';
import { category, dish } from '../apps/api/test/shapes.ts';
import { BUILT_POS } from '../playwright.config.ts';
import { connectPhone, enterPin, finishSignUp, open, PHONE, POS, picture, startSignUp } from './helpers.ts';

const api = (page: Page, app = POS) => ({
  async post(path: string, data: object) {
    const headers = { origin: app, 'idempotency-key': randomUUID() };
    const response = await page.request.post(`${app}/v1${path}`, { data, headers });
    expect(response.ok(), await response.text()).toBe(true);
    // biome-ignore lint/suspicious/noExplicitAny: test code reads many shapes
    return (await response.json().catch(() => ({}))) as any;
  },
  async put(path: string, data: object) {
    const response = await page.request.put(`${app}/v1${path}`, { data, headers: { origin: app } });
    expect(response.ok(), await response.text()).toBe(true);
  },
  // biome-ignore lint/suspicious/noExplicitAny: test code reads many shapes
  get: async (path: string): Promise<any> => (await page.request.get(`${app}/v1${path}`)).json(),
});

/** A restaurant with a small menu, six tables, a waiter and a manager. */
async function restaurant(browser: Browser) {
  const email = `owner-${randomUUID().slice(0, 8)}@example.test`;
  const owner = await open(browser, POS);
  await startSignUp(owner, 'Spice Garden', email);
  await finishSignUp(owner, email);
  const call = api(owner);
  const me = await call.get('/auth/me');
  const branchId: string = me.branches[0].id;
  const mains = await call.post('/menu/categories', category('Mains'));
  const add = (name: string, rupees: number, more: object = {}) =>
    call.post(
      '/menu/items',
      dish(mains.id, name, { variants: [{ name: 'Regular', price_paise: rupees * 100 }], ...more }),
    );
  await add('Dal Makhani', 220, { short_code: '104' });
  await add('Butter Naan', 60, { short_code: '201' });
  await add('Jeera Rice', 150);
  const spice = await call.post('/menu/modifier-groups', {
    name: 'Spice',
    min_select: 1,
    max_select: 1,
    options: [
      { name: 'Mild', price_paise: 0 },
      { name: 'Hot', price_paise: 0 },
    ],
  });
  await add('Paneer Butter Masala', 270, { modifier_group_ids: [spice.id] });
  await call.post('/tables', { branch_id: branchId, area_id: null, seats: 4, labels: ['1', '2', '3', '4', '5', '6'] });
  const { roles } = await call.get('/roles');
  const role = (key: string) => roles.find((r: { key: string }) => r.key === key).id;
  const person = (display_name: string, key: string, pin: string) =>
    call.post('/staff', { display_name, role_id: role(key), branch_ids: [branchId], pin });
  await person('Ravi', 'waiter', '4826');
  await person('Meera', 'manager', '5937');
  return { owner, call, branchId };
}

test('a waiter takes orders, takes a dish back, moves and joins tables', async ({ browser }) => {
  const { owner, call, branchId } = await restaurant(browser);
  const errors: string[] = [];
  const watch = (page: Page) => page.on('pageerror', (error) => errors.push(error.message));
  watch(owner);
  const waiter = await connectPhone(browser, owner, 'Waiter phone', 'waiter');
  watch(waiter);
  await enterPin(waiter, 'Ravi', '4826');
  await owner.getByRole('link', { name: 'Floor', exact: true }).click();

  // ── Three dishes to the kitchen in six taps ──
  let taps = 0;
  const tap = async (target: Locator) => {
    taps++;
    await target.click();
  };
  await tap(waiter.getByRole('button', { name: 'Table 2, Free' }));
  await tap(waiter.getByRole('button', { name: 'Dal Makhani', exact: true }));
  await tap(waiter.getByRole('button', { name: 'Butter Naan', exact: true }));
  await tap(waiter.getByRole('button', { name: 'Jeera Rice', exact: true }));
  await picture(waiter, '70-phone-dishes');
  await tap(waiter.getByRole('button', { name: /^Review 3 new/ }));
  await picture(waiter, '71-phone-review');
  await tap(waiter.getByRole('button', { name: 'Send 3 dishes · ₹430' }));
  expect(taps).toBeLessThanOrEqual(6);
  await expect(waiter.getByText('Sent to the kitchen.')).toBeVisible();
  await expect(owner.getByRole('button', { name: /^Table 2, Seated/ })).toContainText('₹430', { timeout: 3000 });

  // ── At the till: a code and Enter, and a dish with a choice ──
  await owner.getByRole('button', { name: /^Table 2, Seated/ }).click();
  await owner.getByRole('searchbox').fill('201');
  await owner.keyboard.press('Enter');
  // Popular comes first once dishes have been sold; the rest is one tap away.
  await owner.getByRole('button', { name: 'Mains', exact: true }).click();
  await owner.getByRole('button', { name: 'Paneer Butter Masala', exact: true }).click();
  await owner.getByRole('dialog').getByLabel('Hot').check();
  await owner.getByRole('dialog').getByRole('button', { name: 'Add for ₹270' }).click();
  await picture(owner, '72-till-table');
  await owner.getByRole('button', { name: 'Send 2 dishes · ₹330' }).click();
  await expect(owner.getByText('Running total')).toBeVisible();
  await expect(owner.getByRole('complementary').getByText('₹760', { exact: true })).toBeVisible();

  // ── A dish goes back: free while fresh, a manager's PIN later ──
  await waiter.getByRole('button', { name: 'Cancel Butter Naan' }).first().click();
  await waiter.getByRole('dialog').getByLabel('Ordered by mistake').check();
  await waiter.getByRole('dialog').getByRole('button', { name: 'Cancel 1 × Butter Naan' }).click();
  await expect(owner.getByRole('complementary').getByText('₹700', { exact: true })).toBeVisible({ timeout: 3000 });
  await agePlacedOrders(branchId);
  await waiter.getByRole('button', { name: 'Cancel Jeera Rice' }).click();
  const dialog = waiter.getByRole('dialog');
  await dialog.getByLabel('Took too long').check();
  await dialog.getByRole('button', { name: 'Cancel 1 × Jeera Rice' }).click();
  await expect(dialog.getByText(/A manager confirms with their PIN/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Meera' }).click();
  await dialog.getByLabel('Manager’s PIN').fill('1111');
  await dialog.getByRole('button', { name: 'Cancel 1 × Jeera Rice' }).click();
  await expect(dialog.getByText('This PIN is wrong.')).toBeVisible();
  await dialog.getByLabel('Manager’s PIN').fill('5937');
  await picture(waiter, '73-phone-cancel-pin');
  await dialog.getByRole('button', { name: 'Cancel 1 × Jeera Rice' }).click();
  await expect(owner.getByRole('complementary').getByText('₹550', { exact: true })).toBeVisible({ timeout: 3000 });
  await expect(waiter.getByText('1 cancelled: Took too long')).toBeVisible();
  await picture(waiter, '74-phone-cancelled');

  // ── A guest at table 3 moves to table 5, then joins the party at table 2 ──
  await call.put(`/branches/${branchId}/qr-ordering`, { enabled: true, approval_mode: 'auto' });
  const { codes } = await call.get(`/branches/${branchId}/qr-ordering`);
  const asha = await open(browser, codes.find((c: { label: string }) => c.label === '3').url, PHONE);
  watch(asha);
  await asha.getByRole('button', { name: 'Add Dal Makhani' }).click();
  await asha.getByRole('button', { name: /View order/ }).click();
  await asha.getByRole('button', { name: 'Send order, ₹220' }).click();
  await expect(asha.getByText('Accepted', { exact: true })).toBeVisible();

  await waiter.getByRole('link', { name: '← Floor' }).click();
  await waiter.getByRole('button', { name: /^Table 3, Seated/ }).click();
  await waiter.getByRole('button', { name: 'Move to another table' }).click();
  await picture(waiter, '75-phone-move');
  await waiter.getByRole('dialog').getByRole('button', { name: /^5\b/ }).click();
  await expect(waiter.getByRole('heading', { name: 'Table 5' })).toBeVisible();
  await expect(asha.locator('header')).toContainText('Table5', { timeout: 3000 });

  await waiter.getByRole('button', { name: 'Join another table' }).click();
  await waiter.getByRole('dialog').getByRole('button', { name: /^2\b/ }).click();
  await picture(waiter, '76-phone-join');
  await waiter.getByRole('button', { name: 'Join tables 5 and 2' }).click();
  await expect(waiter.getByRole('heading', { name: 'Tables 2 + 5' })).toBeVisible();
  await expect(asha.getByText('Paneer Butter Masala')).toBeVisible({ timeout: 5000 });
  await expect(asha.getByText('₹770')).toBeVisible();
  await owner.getByRole('link', { name: 'Floor', exact: true }).click();
  await expect(owner.getByRole('button', { name: /^Table 5, with table 2/ })).toBeVisible();
  await picture(owner, '77-floor-joined');
  // The guest still orders, into the joined bill.
  await asha.getByRole('button', { name: 'Menu' }).click();
  await asha.getByRole('button', { name: 'Add Jeera Rice' }).click();
  await asha.getByRole('button', { name: /View order/ }).click();
  await asha.getByRole('button', { name: 'Send order, ₹150' }).click();
  await expect(owner.getByRole('button', { name: /^Table 2, Seated/ })).toContainText('₹920', { timeout: 3000 });

  // ── The Wi-Fi drops: the order waits on the phone, and goes when it is back ──
  await waiter.getByRole('link', { name: '← Floor' }).click();
  await waiter.context().setOffline(true);
  await waiter.getByRole('button', { name: 'Table 4, Free' }).click();
  await waiter.getByRole('button', { name: 'Dal Makhani', exact: true }).click();
  await waiter.getByRole('button', { name: /^Review 1 new/ }).click();
  await waiter.getByRole('button', { name: 'Send 1 dish · ₹220' }).click();
  await expect(waiter.getByText(/Saved on this device/)).toBeVisible();
  await expect(waiter.getByText('The order for table 4 is saved on this device and not sent yet.')).toBeVisible();
  await picture(waiter, '78-phone-offline');
  await waiter.context().setOffline(false);
  await expect(owner.getByRole('button', { name: /^Table 4, Seated/ })).toContainText('₹220', { timeout: 15_000 });
  await expect(waiter.getByText(/is saved on this device/)).toHaveCount(0);

  // ── Today's orders, with who took them ──
  await owner.getByRole('link', { name: /^Orders/ }).click();
  await expect(owner.getByText('Earlier today')).toBeVisible();
  await expect(owner.getByText(/Taken by Ravi/).first()).toBeVisible();
  await picture(owner, '79-orders-today');
  expect(errors).toEqual([]);
});

test('the built till opens and takes an order without a connection', async ({ browser }) => {
  const { owner, call } = await restaurant(browser);
  const phone = await connectPhone(browser, owner, 'Waiter phone', 'waiter', BUILT_POS);
  await enterPin(phone, 'Ravi', '4826');
  // The service worker controls the page from the next load on, and keeps its files.
  await phone.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await phone.reload();
  await expect(phone.getByRole('heading', { name: 'Floor' })).toBeVisible();
  await phone.getByRole('button', { name: 'Table 1, Free' }).click();
  await expect(phone.getByRole('button', { name: 'Dal Makhani', exact: true })).toBeVisible();
  await phone.waitForTimeout(1_500); // the screens are written to the device a second after a change

  await phone.context().setOffline(true);
  await phone.reload();
  await expect(phone.getByRole('heading', { name: 'Table 1' })).toBeVisible();
  await expect(phone.getByText(/^Not connected/)).toBeVisible({ timeout: 15_000 });
  await phone.getByRole('button', { name: 'Dal Makhani', exact: true }).click();
  await phone.getByRole('button', { name: /^Review 1 new/ }).click();
  await phone.getByRole('button', { name: 'Send 1 dish · ₹220' }).click();
  await expect(phone.getByText(/Saved on this device/)).toBeVisible();
  await picture(phone, '80-built-offline');
  await phone.context().setOffline(false);
  await expect
    .poll(
      async () =>
        (await call.get(`/branches/${(await call.get('/auth/me')).branches[0].id}/floor`)).tables[0].session
          ?.total_paise,
      {
        timeout: 20_000,
      },
    )
    .toBe(22_000);
});

/** Six minutes pass: dishes sent now can no longer go back without a manager. */
async function agePlacedOrders(branchId: string) {
  const env = parseEnv(readFileSync('.env', 'utf8'));
  const db = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
  await db.connect();
  await db.query(`update app.orders set decided_at = now() - interval '6 minutes' where branch_id = $1`, [branchId]);
  await db.end();
}
