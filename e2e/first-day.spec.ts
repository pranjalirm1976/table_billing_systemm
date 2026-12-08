// The first day of a restaurant, in real browsers against the real login service.
import { execFileSync, execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { codeFor, totp } from '../apps/api/test/person.ts';

const POS = 'http://localhost:5173';
const ADMIN = 'http://localhost:5174';
const PASSWORD = 'correct horse battery';
const localSecretKey = (): string =>
  JSON.parse(execSync('npx supabase status -o json', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
    .SECRET_KEY;

const open = async (browser: Browser, url: string, viewport = { width: 1280, height: 800 }) => {
  const page = await (await browser.newContext({ viewport })).newPage();
  await page.goto(url);
  return page;
};
const picture = (page: Page, name: string) =>
  page.screenshot({ path: `test-results/screens/${name}.png`, fullPage: true });

test('an owner signs up, connects a phone, and a waiter uses a PIN', async ({ browser }) => {
  const run = randomUUID().slice(0, 8);
  const restaurant = `Udupi ${run}`;
  const email = `owner-${run}@example.test`;

  const owner = await open(browser, POS);
  await expect(owner.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await picture(owner, '01-login');
  await owner.getByRole('button', { name: 'Create an account' }).click();
  await owner.getByLabel('Restaurant name').fill(restaurant);
  await owner.getByLabel('State').selectOption({ label: 'Karnataka' });
  await owner.getByLabel('Your name').fill('Asha Rao');
  await owner.getByLabel('Email').fill(email);
  await owner.getByLabel('Password').fill('short');
  await owner.getByRole('button', { name: 'Continue' }).click();
  await expect(owner.getByLabel('Password')).toHaveAttribute('aria-invalid', 'true');
  await picture(owner, '02-signup-error');
  await owner.getByLabel('Password').fill(PASSWORD);
  await owner.getByRole('button', { name: 'Continue' }).click();
  await owner.getByLabel('Code').fill(await codeFor(email));
  await owner.getByRole('button', { name: 'Confirm' }).click();

  await expect(owner.getByRole('heading', { name: 'Hello Asha Rao' })).toBeVisible();
  await expect(owner.getByText('Live', { exact: true })).toBeVisible();
  await picture(owner, '03-home');

  await owner.getByRole('link', { name: 'Staff', exact: true }).click();
  await owner.getByRole('button', { name: 'Add person' }).click();
  const dialog = owner.getByRole('dialog');
  await dialog.getByLabel('Name').fill('Ravi');
  await dialog.getByRole('textbox', { name: 'PIN' }).fill('4826');
  await picture(owner, '04-add-person');
  await dialog.getByRole('button', { name: 'Add person' }).click();
  await expect(owner.getByRole('button', { name: 'Edit Ravi' })).toBeVisible();
  await picture(owner, '05-staff');

  await owner.getByRole('link', { name: 'Settings', exact: true }).click();
  await owner.getByRole('button', { name: 'Add device' }).click();
  await dialog.getByLabel('Name').fill('Waiter phone 1');
  await dialog.getByLabel('Used as').selectOption('waiter');
  await dialog.getByRole('button', { name: 'Get code' }).click();
  const code = (await dialog.locator('.text-4xl').textContent()) ?? '';
  await picture(owner, '06-device-code');

  const phone = await open(browser, POS, { width: 390, height: 844 });
  await phone.getByRole('button', { name: 'Connect this device with a code' }).click();
  await phone.getByLabel('Code').fill(code);
  await picture(phone, '07-phone-connect');
  await phone.getByRole('button', { name: 'Connect', exact: true }).click();
  // The owner's window learns about it by itself.
  await expect(dialog.getByText('Waiter phone 1 is connected.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();

  await phone.getByRole('button', { name: /Ravi/ }).click();
  for (const digit of '1111') await phone.getByRole('button', { name: digit, exact: true }).click();
  await phone.getByRole('button', { name: 'Enter', exact: true }).click();
  await expect(phone.getByRole('alert')).toBeVisible();
  await picture(phone, '08-phone-wrong-pin');
  for (const digit of '4826') await phone.getByRole('button', { name: digit, exact: true }).click();
  await phone.getByRole('button', { name: 'Enter', exact: true }).click();
  await expect(phone.getByRole('heading', { name: 'Hello Ravi' })).toBeVisible();
  await expect(phone.getByRole('link', { name: 'Staff', exact: true })).toHaveCount(0);
  await expect(phone.getByText('Live', { exact: true })).toBeVisible();
  await picture(phone, '09-phone-home');

  // Locked without a connection: the session must not come back with the connection.
  const answerLogout = '**/v1/auth/logout';
  await phone.route(answerLogout, (route) => route.abort());
  await phone.getByRole('button', { name: 'Lock' }).click();
  await expect(phone.getByRole('button', { name: 'Try again' })).toBeVisible();
  await phone.unroute(answerLogout);
  await phone.getByRole('button', { name: 'Try again' }).click();
  await phone.getByRole('button', { name: /Ravi/ }).click();
  await phone.keyboard.type('4826');
  await phone.getByRole('button', { name: 'Enter', exact: true }).click();
  await expect(phone.getByText('Live', { exact: true })).toBeVisible();

  // One wrong field: the message stays although the name was already saved.
  await owner.getByLabel('Restaurant name').fill(`${restaurant} Grand`);
  await owner.getByLabel('FSSAI licence number').fill('123');
  await owner.getByRole('button', { name: 'Save business details' }).click();
  await expect(owner.getByLabel('FSSAI licence number')).toHaveAttribute('aria-invalid', 'true');
  await owner.getByLabel('FSSAI licence number').fill('');
  await owner.getByLabel('Address').fill('12 Car Street, Udupi');
  await owner.getByLabel('Phone', { exact: true }).fill('9876543210');
  await owner.getByRole('button', { name: 'Save business details' }).click();
  await expect(phone.getByText(`${restaurant} Grand`)).toBeVisible({ timeout: 2000 });
  await expect(owner.getByText('Saved', { exact: true })).toBeVisible();
  await picture(owner, '10-settings');

  await owner.getByRole('link', { name: 'History', exact: true }).click();
  await expect(owner.getByText('connected a device')).toBeVisible();
  await picture(owner, '11-history');

  // A lost phone stops working while someone is signed in on it.
  await owner.getByRole('link', { name: 'Settings', exact: true }).click();
  await owner.getByRole('button', { name: 'Remove Waiter phone 1' }).click();
  await dialog.getByRole('button', { name: 'Remove Waiter phone 1' }).click();
  await expect(phone.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await owner.setViewportSize({ width: 390, height: 844 });
  await picture(owner, '12-settings-phone');

  // Super Admin
  const adminEmail = `admin-${run}@example.test`;
  execFileSync(
    process.execPath,
    ['--env-file=.env', 'database/create-platform-admin.ts', adminEmail, 'Platform Owner'],
    { env: { ...process.env, ADMIN_PASSWORD: PASSWORD, SUPABASE_SECRET_KEY: localSecretKey() } },
  );
  const admin = await open(browser, ADMIN);
  await admin.getByLabel('Email').fill(adminEmail);
  await admin.getByLabel('Password').fill(PASSWORD);
  await admin.getByRole('button', { name: 'Log in' }).click();
  await admin.getByRole('button', { name: 'Continue' }).click();
  const secret = (await admin.locator('code').textContent()) ?? '';
  await picture(admin, '13-admin-two-step');
  await admin.getByLabel('6 digits').fill(totp(secret));
  await admin.getByRole('button', { name: 'Turn on two-step login' }).click();
  await admin.getByLabel('Email').fill(adminEmail);
  await admin.getByLabel('Password').fill(PASSWORD);
  await admin.getByLabel('6 digits from your authenticator app').fill(totp(secret));
  await admin.getByRole('button', { name: 'Log in' }).click();
  await admin.getByRole('searchbox').fill(run);
  await admin.getByRole('button', { name: `Manage ${restaurant} Grand` }).click();
  await picture(admin, '14-admin-manage');
  const manage = admin.getByRole('dialog');
  await manage.getByLabel('Reason').last().fill('Test of suspension');
  await manage.getByRole('button', { name: /^Suspend/ }).click();
  await expect(admin.getByText('Suspended')).toBeVisible();
  await picture(admin, '15-admin-list');

  await owner.reload();
  await expect(owner.getByRole('heading', { name: 'Log in' })).toBeVisible();
});
