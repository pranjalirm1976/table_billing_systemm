import { type Browser, expect, type Page } from '@playwright/test';
import { codeFor } from '../apps/api/test/person.ts';

export const POS = 'http://localhost:5173';
export const PASSWORD = 'correct horse battery';
export const PHONE = { width: 390, height: 844 };

export const open = async (browser: Browser, url: string, viewport = { width: 1280, height: 800 }) => {
  const page = await (await browser.newContext({ viewport })).newPage();
  await page.goto(url);
  return page;
};
export const picture = (page: Page, name: string) =>
  page.screenshot({ path: `test-results/screens/${name}.png`, fullPage: true });

/** Fills in the sign-up form up to the password. */
export async function startSignUp(page: Page, restaurant: string, email: string) {
  await page.getByRole('button', { name: 'Create an account' }).click();
  await page.getByLabel('Restaurant name').fill(restaurant);
  await page.getByLabel('State').selectOption({ label: 'Karnataka' });
  await page.getByLabel('Your name').fill('Asha Rao');
  await page.getByLabel('Email').fill(email);
}
export async function finishSignUp(page: Page, email: string) {
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Code').fill(await codeFor(email));
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByRole('heading', { name: 'Floor' })).toBeVisible();
  await expect(page.getByText('Live', { exact: true })).toBeVisible();
}

export async function addPerson(owner: Page, name: string, role: string, pin: string) {
  await owner.getByRole('link', { name: 'Staff', exact: true }).click();
  await owner.getByRole('button', { name: 'Add person' }).click();
  const dialog = owner.getByRole('dialog');
  await dialog.getByLabel('Name').fill(name);
  await dialog.getByLabel('Role').selectOption({ label: role });
  await dialog.getByRole('textbox', { name: 'PIN' }).fill(pin);
  await dialog.getByRole('button', { name: 'Add person' }).click();
  await expect(owner.getByRole('button', { name: `Edit ${name}` })).toBeVisible();
}

/** Connects a new phone and returns it at the list of people. */
export async function connectPhone(
  browser: Browser,
  owner: Page,
  name: string,
  usedAs: string,
  app = POS,
  viewport = PHONE,
) {
  await owner.getByRole('link', { name: 'Settings', exact: true }).click();
  await owner.getByRole('button', { name: 'Add device' }).click();
  const dialog = owner.getByRole('dialog');
  await dialog.getByLabel('Name').fill(name);
  await dialog.getByLabel('Used as').selectOption(usedAs);
  await dialog.getByRole('button', { name: 'Get code' }).click();
  const code = (await dialog.locator('.text-4xl').textContent()) ?? '';
  const phone = await open(browser, app, viewport);
  await phone.getByRole('button', { name: 'Connect this device with a code' }).click();
  await phone.getByLabel('Code').fill(code);
  await phone.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(dialog.getByText(`${name} is connected.`)).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  return phone;
}

export async function enterPin(phone: Page, name: string, pin: string) {
  await phone.getByRole('button', { name: new RegExp(name) }).click();
  await phone.keyboard.type(pin);
  await phone.getByRole('button', { name: 'Enter', exact: true }).click();
  await expect(phone.getByText('Live', { exact: true })).toBeVisible();
}
