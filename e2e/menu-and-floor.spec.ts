// A restaurant puts its menu and tables in, and the first guests sit down.
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { addPerson, connectPhone, enterPin, finishSignUp, open, PHONE, POS, picture, startSignUp } from './helpers.ts';

test('a menu comes from a spreadsheet, and a seated table shows everywhere', async ({ browser }) => {
  const email = `owner-${randomUUID().slice(0, 8)}@example.test`;
  const owner = await open(browser, POS);
  const errors: string[] = [];
  owner.on('pageerror', (error) => errors.push(error.message));
  await startSignUp(owner, 'Spice Garden', email);
  await finishSignUp(owner, email);
  const dialog = owner.getByRole('dialog');
  const menuLink = owner.getByRole('link', { name: 'Menu', exact: true });
  const settings = async (tab: string) => {
    await owner.getByRole('link', { name: 'Settings', exact: true }).click();
    await owner.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: tab }).click();
  };

  // ── Tables ──
  await settings('Tables');
  await owner.getByRole('button', { name: 'Add area' }).click();
  await dialog.getByLabel('Name').fill('Terrace');
  await dialog.getByRole('button', { name: 'Add area' }).click();
  await owner.getByRole('button', { name: 'Add tables' }).click();
  await dialog.getByLabel('Table numbers').fill('1-12, 14');
  await dialog.getByRole('button', { name: 'Add tables' }).click();
  await expect(owner.getByRole('button', { name: 'Edit table 14' })).toBeVisible();
  await owner.getByRole('button', { name: 'Add tables' }).click();
  await dialog.getByLabel('Table numbers').fill('T1-T4');
  await dialog.getByLabel('Area').selectOption({ label: 'Terrace' });
  await dialog.getByRole('button', { name: 'Add tables' }).click();
  await expect(owner.getByRole('button', { name: 'Edit table T4' })).toBeVisible();
  await picture(owner, '20-settings-tables');

  // ── Menu from a spreadsheet ──
  await menuLink.click();
  await picture(owner, '21-menu-empty');
  await owner.getByRole('link', { name: 'Import spreadsheet' }).click();
  await picture(owner, '22-import');
  await owner.getByLabel('Choose file').setInputFiles('e2e/fixtures/messy-menu.xlsx');
  await expect(owner.getByText('"Chef Special Platter" has no price.')).toBeVisible();
  await expect(owner.getByText('"Pomfret Tandoori" has no price.')).toBeVisible();
  await expect(owner.getByText(/"Garlic Naan" is already in row/)).toBeVisible();
  await picture(owner, '23-import-preview');
  const importButton = owner.getByRole('button', { name: 'Import 104 dishes' });
  await expect(importButton).toBeDisabled();
  await owner.getByLabel('Kind of food of Malai Tikka').selectOption('non_veg');
  await owner.getByRole('checkbox').check();
  await importButton.click();
  await expect(owner.getByText('104 dishes added, 0 updated.')).toBeVisible();
  await owner.getByRole('link', { name: 'See the menu' }).click();
  await expect(owner.getByRole('button', { name: 'Edit Tomato Soup' })).toContainText('₹120');
  await owner.getByRole('button', { name: /^Rice & Biryani/ }).click();
  await expect(owner.getByRole('button', { name: 'Edit Chicken Biryani' })).toContainText('Half ₹180, Full ₹300');
  await picture(owner, '24-menu');

  // ── A choice, and a dish with photo, sizes and that choice ──
  await owner.getByRole('button', { name: 'Choices' }).click();
  await dialog.getByRole('button', { name: 'Add choice' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Raita');
  await dialog.getByLabel('Option 1').fill('Plain');
  await dialog.getByRole('button', { name: 'Add option' }).click();
  await dialog.getByLabel('Option 2').fill('Boondi');
  await dialog.getByLabel('Extra ₹').nth(1).fill('20');
  await picture(owner, '25-choice');
  await dialog.getByRole('button', { name: 'Add choice' }).click();
  await dialog.getByRole('button', { name: 'Close' }).click();

  await owner.getByRole('button', { name: 'Edit Chicken Biryani' }).click();
  await dialog.getByLabel('Price in ₹').nth(1).fill('free');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByLabel('Price in ₹').nth(1)).toHaveAttribute('aria-invalid', 'true');
  await dialog.getByLabel('Price in ₹').nth(1).fill('320');
  const photo = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#b5651d' } })
    .jpeg()
    .toBuffer();
  await dialog.getByLabel('Choose photo').setInputFiles({ name: 'biryani.jpg', mimeType: 'image/jpeg', buffer: photo });
  await expect(dialog.getByRole('button', { name: 'Remove photo' })).toBeVisible();
  await dialog.getByRole('checkbox', { name: /Raita/ }).check();
  await picture(owner, '26-dish');
  await dialog.getByRole('button', { name: 'Save' }).click();
  const biryani = owner.getByRole('button', { name: 'Edit Chicken Biryani' });
  await expect(biryani).toContainText('Full ₹320');
  await expect
    .poll(() => biryani.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);

  await owner.getByRole('button', { name: 'Add dish' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Hyderabadi Biryani');
  await dialog.getByRole('radio', { name: 'Non-veg' }).check();
  await dialog.getByLabel('Price in ₹').fill('360');
  await dialog.getByRole('button', { name: 'Add dish' }).click();
  await expect(dialog.getByText('Hyderabadi Biryani is on the menu.')).toBeVisible();
  await picture(owner, '27-dish-added');
  await dialog.getByRole('button', { name: 'Close' }).click();

  // ── Order of the menu ──
  await owner.getByRole('button', { name: 'Change order' }).click();
  await owner.getByRole('button', { name: 'Move Hyderabadi Biryani up' }).click();
  await expect(owner.locator('section li').nth(-2)).toContainText('Hyderabadi Biryani');
  await picture(owner, '28-sorting');
  await owner.getByRole('button', { name: 'Finish sorting' }).click();
  await owner.reload();
  await owner.getByRole('button', { name: /^Rice & Biryani/ }).click();
  await expect(owner.locator('section li').nth(-2)).toContainText('Hyderabadi Biryani');

  // ── Tax and kitchen ──
  await settings('Taxes');
  await owner.getByRole('button', { name: 'Add tax' }).click();
  await dialog.getByLabel('Name').fill('Food and drinks');
  await dialog.getByLabel('Total rate in %').fill('5');
  await dialog.getByRole('button', { name: 'Add tax' }).click();
  await owner.getByRole('button', { name: 'Edit Food and drinks' }).click();
  await dialog.getByLabel('Total rate in %').fill('12.5');
  await picture(owner, '29-plan-rate');
  await dialog.getByRole('button', { name: 'Plan this rate' }).click();
  await expect(owner.getByText(/GST 12.5%.*, from /)).toBeVisible();
  await expect(owner.getByText('GST 5%, half as CGST and half as SGST')).toBeVisible();
  await picture(owner, '30-settings-taxes');

  await settings('Kitchen');
  await owner.getByRole('button', { name: 'Add station' }).click();
  await dialog.getByLabel('Name').fill('Tandoor');
  await dialog.getByRole('button', { name: 'Add station' }).click();
  await expect(owner.getByRole('button', { name: 'Edit Tandoor' })).toBeVisible();
  await picture(owner, '31-settings-kitchen');
  await menuLink.click();
  await owner.getByRole('button', { name: /^Breads/ }).click();
  await owner.getByRole('button', { name: 'Edit category' }).click();
  await dialog.getByLabel('Cooked at').selectOption({ label: 'Tandoor' });
  await dialog.getByRole('button', { name: 'Save' }).click();
  await owner.getByRole('button', { name: 'Edit Garlic Naan' }).click();
  await expect(dialog.getByLabel('Cooked at').locator('option:checked')).toHaveText('Tandoor');
  await dialog.getByRole('button', { name: 'Close' }).click();

  // ── Service: a waiter seats guests, the owner sees it without touching anything ──
  await addPerson(owner, 'Ravi', 'Waiter', '4826');
  await addPerson(owner, 'Meena', 'Kitchen staff', '7391');
  const waiter = await connectPhone(browser, owner, 'Waiter phone', 'waiter');
  const cook = await connectPhone(browser, owner, 'Kitchen phone', 'kds');
  await enterPin(waiter, 'Ravi', '4826');
  await enterPin(cook, 'Meena', '7391');
  await owner.getByRole('link', { name: 'Floor', exact: true }).click();

  const back = () => waiter.getByRole('link', { name: '← Floor' }).click();
  await waiter.getByRole('button', { name: 'Table 3, Free' }).click();
  await picture(waiter, '32-phone-seat');
  await waiter.getByRole('button', { name: 'Seat 4 guests' }).click();
  await expect(owner.getByRole('button', { name: /^Table 3, Seated/ })).toBeVisible({ timeout: 2000 });
  await back();
  await waiter.getByRole('button', { name: 'Table T2, Free' }).click();
  await waiter.getByRole('tab', { name: 'Table' }).click();
  await waiter.getByRole('button', { name: 'Reserved' }).click();
  await expect(owner.getByRole('button', { name: 'Table T2, Reserved' })).toBeVisible({ timeout: 2000 });
  await back();
  await waiter.getByRole('button', { name: 'Table 7, Free' }).click();
  await waiter.getByRole('tab', { name: 'Table' }).click();
  await waiter.getByRole('button', { name: 'Cleaning' }).click();
  await expect(owner.getByRole('button', { name: 'Table 7, Cleaning' })).toBeVisible({ timeout: 2000 });
  await back();
  await picture(owner, '33-floor');
  await picture(waiter, '34-phone-floor');
  await waiter.getByRole('button', { name: /^Table 3, Seated/ }).click();
  await waiter.getByRole('button', { name: 'One guest more' }).click();
  await expect(waiter.getByRole('complementary').getByRole('status').first()).toHaveText('5');
  await picture(waiter, '35-phone-visit');
  await waiter.getByRole('button', { name: 'Nothing ordered, free table 3' }).click();
  await expect(owner.getByRole('button', { name: 'Table 3, Free' })).toBeVisible({ timeout: 2000 });

  // ── The kitchen has run out of something ──
  await menuLink.click();
  // The cook opens on the kitchen screen; what ran out is one tap away.
  await expect(cook.getByText('Nothing to cook.', { exact: false })).toBeVisible();
  await cook.getByRole('link', { name: 'Sold out', exact: true }).click();
  await cook.getByRole('searchbox').fill('tikka');
  await picture(cook, '36-phone-sold-out');
  await cook.getByRole('button', { name: 'Paneer Tikka: sold out today' }).click();
  await expect(cook.getByText('Back tomorrow')).toBeVisible();
  await picture(cook, '37-phone-sold-out-done');
  await owner.getByRole('button', { name: /^Starters Veg/ }).click();
  await expect(owner.getByRole('button', { name: 'Edit Paneer Tikka' })).toContainText('Sold out');
  await cook.getByRole('button', { name: 'Paneer Tikka: available again' }).click();
  await expect(owner.getByRole('button', { name: 'Edit Paneer Tikka' })).not.toContainText('Sold out');
  await expect(cook.getByRole('link', { name: 'Menu', exact: true })).toHaveCount(0);

  // ── The same screens on the owner's own phone ──
  await owner.setViewportSize(PHONE);
  await picture(owner, '38-phone-menu');
  await owner.getByRole('button', { name: 'Edit Paneer Tikka' }).click();
  await picture(owner, '39-phone-dish');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await owner.getByRole('link', { name: 'History', exact: true }).click();
  await expect(owner.getByText('imported a menu')).toBeVisible();
  await expect(owner.getByText('changed a dish: Chicken Biryani')).toBeVisible();
  await expect(owner.getByText('planned a tax rate: Food and drinks')).toBeVisible();
  await picture(owner, '40-phone-history');
  expect(errors).toEqual([]);
});
