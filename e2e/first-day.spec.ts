// The first day of a restaurant, in real browsers against the real login service.
import { execFileSync, execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { totp } from '../apps/api/test/person.ts';
import { finishSignUp, open, PASSWORD, PHONE, POS, picture, startSignUp } from './helpers.ts';

const ADMIN = 'http://localhost:5174';
const localSecretKey = (): string =>
  JSON.parse(execSync('npx supabase status -o json', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
    .SECRET_KEY;

test('an owner signs up, connects a phone, and a waiter uses a PIN', async ({ browser }) => {
  // Sign-up, two-step login and support both ways: the longest walk through the app.
  test.setTimeout(240_000);
  const run = randomUUID().slice(0, 8);
  const restaurant = `Udupi ${run}`;
  const email = `owner-${run}@example.test`;

  const owner = await open(browser, POS);
  await expect(owner.getByRole('heading', { name: 'Log in' })).toBeVisible();
  await picture(owner, '01-login');
  await startSignUp(owner, restaurant, email);
  await owner.getByLabel('Password').fill('short');
  await owner.getByRole('button', { name: 'Continue' }).click();
  await expect(owner.getByLabel('Password')).toHaveAttribute('aria-invalid', 'true');
  await picture(owner, '02-signup-error');
  await finishSignUp(owner, email);
  await expect(owner.getByText('10 steps left to get ready')).toBeVisible();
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

  const phone = await open(browser, POS, PHONE);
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
  await expect(phone.getByRole('heading', { name: 'Floor' })).toBeVisible();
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
  await owner.setViewportSize(PHONE);
  await picture(owner, '12-settings-phone');
  await owner.setViewportSize({ width: 1280, height: 800 });

  // The owner asks support, and lets them look for two hours.
  await owner.getByRole('link', { name: 'Help', exact: true }).click();
  await owner.getByRole('button', { name: 'Ask a question' }).click();
  await owner.getByLabel('Subject').fill('Bill printer is blank');
  await owner.getByLabel('What happened').fill('It feeds paper but prints nothing.');
  await owner.getByRole('button', { name: 'Send question' }).click();
  await expect(owner.getByRole('dialog').getByText('It feeds paper but prints nothing.')).toBeVisible();
  await owner.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  await owner.getByLabel('Why').fill('The printer question');
  await owner.getByRole('button', { name: 'Let support look' }).click();
  await expect(owner.getByText(/Support can look until/)).toBeVisible();
  await owner.getByRole('link', { name: 'Settings', exact: true }).click();
  await owner.getByRole('link', { name: 'Plan', exact: true }).click();
  await expect(owner.getByText(/^Free trial until/)).toBeVisible();
  await picture(owner, '12b-plan');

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
  // Today: the question waits, and the new restaurant has not billed yet.
  await admin.getByRole('button', { name: new RegExp(`Bill printer is blank.*${restaurant} Grand`) }).click();
  await picture(admin, '14-admin-today');
  await admin.getByLabel('Answer').fill('Please check that the paper is not in upside down.');
  await admin.getByRole('button', { name: 'Send answer' }).click();
  await expect(admin.getByRole('dialog').getByText(/upside down/)).toBeVisible();
  await admin.getByRole('dialog').getByRole('button', { name: 'Close' }).click();

  await owner.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Help' }).click();
  await owner.reload();
  await expect(owner.getByText('Support answered')).toBeVisible();

  await admin.getByRole('link', { name: 'Restaurants', exact: true }).click();
  await admin.getByRole('searchbox').fill(run);
  await admin.getByRole('button', { name: `${restaurant} Grand` }).click();
  await expect(admin.getByText(`owner-${run}@example.test`)).toBeVisible();
  await admin.getByRole('button', { name: 'Look now' }).click();
  await expect(admin.getByRole('dialog').getByText('support.access_given')).toBeVisible();
  await admin.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  await picture(admin, '15-admin-profile');
  await admin.getByRole('button', { name: 'Change plan or status' }).click();
  const manage = admin.getByRole('dialog');
  await manage.getByLabel('Reason').last().fill('Test of suspension');
  await manage.getByRole('button', { name: /^Suspend/ }).click();
  await expect(admin.getByText('Suspended')).toBeVisible();
  await admin.getByRole('link', { name: 'Audit', exact: true }).click();
  await expect(admin.getByRole('row', { name: new RegExp(`${restaurant} Grand.*Suspended`) })).toBeVisible();
  await picture(admin, '16-admin-audit');

  await owner.reload();
  await expect(owner.getByRole('heading', { name: 'Log in' })).toBeVisible();
});
