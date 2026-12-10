// From the printed code on the table to an accepted order.
import { randomUUID } from 'node:crypto';
import { type Browser, expect, type Page, test } from '@playwright/test';
import jsQR from 'jsqr';
import sharp from 'sharp';
import { category, dish } from '../apps/api/test/shapes.ts';
import { addPerson, connectPhone, enterPin, finishSignUp, open, PHONE, POS, picture, startSignUp } from './helpers.ts';

/** Reads a code from a picture, as a camera would. */
async function scan(png: Buffer) {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data ?? 'not readable';
}

const guestPhone = async (browser: Browser, url: string) => open(browser, url, PHONE);
const post = async (page: Page, path: string, data: object) => {
  const headers = { origin: POS, 'idempotency-key': randomUUID() };
  const response = await page.request.post(`${POS}/v1${path}`, { data, headers });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json().catch(() => ({}))) as { id: string };
};

test('a guest scans, orders over a bad connection and is served', async ({ browser }) => {
  const email = `owner-${randomUUID().slice(0, 8)}@example.test`;
  const owner = await open(browser, POS);
  const errors: string[] = [];
  const watch = (page: Page) => page.on('pageerror', (error) => errors.push(error.message));
  watch(owner);
  await startSignUp(owner, 'Spice Garden', email);
  await finishSignUp(owner, email);

  // ── The menu. Its screens have their own test. ──
  const starters = await post(owner, '/menu/categories', category('Starters', { name_hi: 'स्टार्टर' }));
  const mains = await post(owner, '/menu/categories', category('Biryani'));
  const drinks = await post(owner, '/menu/categories', category('Drinks'));
  const raita = await post(owner, '/menu/modifier-groups', {
    name: 'Raita',
    min_select: 1,
    max_select: 1,
    options: [
      { name: 'Plain', price_paise: 0 },
      { name: 'Boondi', price_paise: 2000 },
    ],
  });
  const about = 'Cottage cheese from the tandoor, with mint chutney';
  await post(owner, '/menu/items', dish(starters.id, 'Paneer Tikka', { name_hi: 'पनीर टिक्का', description: about }));
  await post(owner, '/menu/items', dish(starters.id, 'Chicken 65', { food_type: 'non_veg' }));
  await post(
    owner,
    '/menu/items',
    dish(mains.id, 'Chicken Biryani', {
      food_type: 'non_veg',
      modifier_group_ids: [raita.id],
      variants: [
        { name: 'Half', price_paise: 18000 },
        { name: 'Full', price_paise: 32000 },
      ],
    }),
  );
  for (const name of ['Masala Chai', 'Sweet Lassi', 'Cold Coffee', 'Fresh Lime Soda', 'Jaljeera', 'Buttermilk']) {
    await post(owner, '/menu/items', dish(drinks.id, name, { variants: [{ name: 'Regular', price_paise: 6000 }] }));
  }

  // ── Tables, codes and a waiter phone ──
  const dialog = owner.getByRole('dialog');
  const qrSettings = async () => {
    await owner.getByRole('link', { name: 'Settings', exact: true }).click();
    await owner.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: 'QR ordering' }).click();
  };
  await qrSettings();
  await owner.getByRole('main').getByRole('link', { name: 'Add tables' }).click();
  await owner.getByRole('button', { name: 'Add tables' }).click();
  await dialog.getByLabel('Table numbers').fill('1-6');
  await dialog.getByRole('button', { name: 'Add tables' }).click();
  await addPerson(owner, 'Ravi', 'Waiter', '4826');
  await qrSettings();
  await owner.getByRole('button', { name: 'Turn on QR ordering' }).click();
  await expect(owner.getByText(/no till or waiter phone is connected/)).toBeVisible();
  const waiter = await connectPhone(browser, owner, 'Waiter phone', 'waiter');
  watch(waiter);
  await enterPin(waiter, 'Ravi', '4826');
  await waiter.evaluate(() => {
    if (typeof AudioContext === 'undefined') return; // the Safari engine on Windows has no sound
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (when) {
      document.body.dataset.rang = 'yes';
      start.call(this, when);
    };
  });
  await qrSettings();
  await expect(owner.getByText('Guests can order now.')).toBeVisible();
  await picture(owner, '50-settings-qr');

  // ── The printed sheet can be scanned ──
  await owner.evaluate(() => {
    window.print = () => {};
  });
  await owner.getByRole('button', { name: 'Print all 6 codes' }).click();
  await owner.emulateMedia({ media: 'print' });
  await owner.setViewportSize({ width: 794, height: 1123 }); // A4
  await expect(owner.getByRole('heading', { name: 'Settings' })).toBeHidden();
  await picture(owner, '51-printed-codes');
  const codes: string[] = [];
  for (const card of await owner.getByTestId('print-sheet').getByRole('listitem').all()) {
    codes.push(await scan(await card.screenshot()));
  }
  expect(codes).toHaveLength(6);
  expect(new Set(codes).size).toBe(6);
  for (const code of codes) expect(code).toMatch(/^http:\/\/localhost:5175\/t\/[\w-]{22}$/);
  await owner.emulateMedia({ media: 'screen' });
  await owner.setViewportSize({ width: 1280, height: 800 });
  await owner.evaluate(() => window.dispatchEvent(new Event('afterprint')));

  // ── Three taps from the menu to the order, and the answer gets lost on the way ──
  const url = codes[2] ?? '';
  const asha = await guestPhone(browser, url);
  watch(asha);
  await expect(asha.getByRole('heading', { name: 'Spice Garden' })).toBeVisible();
  await picture(asha, '52-guest-menu');
  let reached = 0;
  await asha.route('**/v1/public/orders', async (route) => {
    await route.fetch(); // the server has the order
    reached++;
    await route.abort(); // the phone never hears about it
  });
  await asha.getByRole('button', { name: 'Add Paneer Tikka' }).click();
  await asha.getByRole('button', { name: /View order/ }).click();
  await picture(asha, '53-guest-order');
  await asha.getByRole('button', { name: 'Send order, ₹280' }).click();
  await expect(asha.getByText(/It will not be ordered twice/)).toBeVisible();
  expect(reached).toBe(3); // the page tried by itself before it asked
  await expect(asha.getByRole('button', { name: 'One Paneer Tikka more' }).last()).toBeDisabled();
  await picture(asha, '54-guest-no-answer');
  await asha.reload(); // even that keeps the order
  await asha.unroute('**/v1/public/orders');
  await asha.getByRole('button', { name: /Not sent yet/ }).click();
  await asha.getByRole('button', { name: 'Try again' }).click();
  await expect(asha.getByText('Sent to the restaurant')).toBeVisible();
  await expect(asha.getByText('Sent to the restaurant')).toHaveCount(1);
  await picture(asha, '55-guest-sent');

  // ── One tap accepts it ──
  await owner.getByRole('link', { name: 'Floor', exact: true }).click();
  await expect(owner.getByRole('button', { name: 'Table 3, Seated, New order' })).toBeVisible();
  await picture(owner, '56-floor-new-order');
  await expect(waiter.getByRole('link', { name: 'Orders 1 waiting' })).toBeVisible();
  if (browser.browserType().name() === 'chromium')
    await expect(waiter.locator('body')).toHaveAttribute('data-rang', 'yes');
  await waiter.getByRole('link', { name: /^Orders/ }).click();
  await picture(waiter, '57-phone-orders');
  await waiter.getByRole('button', { name: 'Accept ₹280' }).click();
  await expect(asha.getByText('Accepted', { exact: true })).toBeVisible({ timeout: 3000 });
  await expect(owner.getByRole('button', { name: /Accept/ })).toHaveCount(0);

  // ── A friend with another phone: sizes, a choice and a note. The table is known now. ──
  const kabir = await guestPhone(browser, url);
  watch(kabir);
  await kabir.getByRole('button', { name: 'Add Chicken Biryani' }).click();
  await kabir.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(kabir.getByText('Please choose what is marked.')).toBeVisible();
  await kabir.getByLabel('Full').check();
  await kabir.getByLabel('Boondi').check();
  await picture(kabir, '58-guest-choices');
  await kabir.getByRole('button', { name: 'Add for ₹340' }).click();
  await kabir.getByRole('button', { name: 'Add Masala Chai' }).click();
  await kabir.getByRole('button', { name: 'One Masala Chai more' }).click();
  await picture(kabir, '59-guest-cart');
  await kabir.getByRole('button', { name: /View order/ }).click();
  await kabir.getByRole('button', { name: 'Add a note for Chicken Biryani' }).click();
  await expect(kabir.getByLabel('Note for Chicken Biryani')).toBeFocused();
  await kabir.keyboard.type('Not too spicy');
  await picture(kabir, '60-guest-order-note');
  await kabir.getByRole('button', { name: 'Send order, ₹460' }).click();
  await expect(kabir.getByText('Accepted', { exact: true })).toHaveCount(2);
  await expect(kabir.getByText('₹740')).toBeVisible();
  await expect(asha.getByText('₹740')).toBeVisible({ timeout: 3000 });
  await kabir.getByRole('button', { name: 'Ask for the bill' }).click();
  await expect(kabir.getByRole('button', { name: 'Bill asked for' })).toBeDisabled();
  await picture(kabir, '61-guest-table');

  // ── Staff see the call, the orders and the total ──
  await owner.getByRole('button', { name: 'Table 3, Seated, Wants bill' }).click();
  await expect(owner.getByText('Not too spicy')).toBeVisible();
  await picture(owner, '62-visit');
  await owner.getByRole('button', { name: 'Wants bill: done' }).click();
  await expect(kabir.getByRole('button', { name: 'Ask for the bill' })).toBeEnabled();

  // ── A joke from outside is refused, and the table is free again ──
  const joker = await guestPhone(browser, codes[4] ?? '');
  watch(joker);
  await joker.getByRole('button', { name: 'Add Chicken 65' }).click();
  await joker.getByRole('button', { name: /View order/ }).click();
  await joker.getByRole('button', { name: /^Send order/ }).click();
  await waiter.getByRole('button', { name: 'Lock' }).click();
  await expect(waiter.getByText('1 order or call is waiting.')).toBeVisible(); // a locked phone shows it too
  await picture(waiter, '63-phone-locked');
  await enterPin(waiter, 'Ravi', '4826');
  await waiter.getByRole('link', { name: /^Orders/ }).click();
  await waiter.getByRole('button', { name: /^Reject order/ }).click();
  await picture(waiter, '64-phone-reject');
  await waiter.getByRole('button', { name: 'We found nobody at this table' }).click();
  await expect(joker.getByText('We found nobody at this table')).toBeVisible({ timeout: 3000 });
  await picture(joker, '65-guest-rejected');
  await waiter.getByText(/Rejected by Ravi/).click();
  await picture(waiter, '66-phone-orders-done');

  // ── The party pays and leaves: the table frees itself ──
  await owner.getByRole('button', { name: /^Bill ₹/ }).click();
  await owner.getByRole('button', { name: 'UPI', exact: true }).click();
  await owner.getByRole('button', { name: /received by UPI$/ }).click();
  await expect(asha.getByRole('heading', { name: 'Thank you for your visit' })).toBeVisible({ timeout: 3000 });
  await asha.getByLabel('5 stars, Excellent').check({ force: true }); // the star is the visible part
  await asha.getByLabel('Anything to tell us? (optional)').fill('The paneer was lovely');
  await picture(asha, '66b-guest-feedback');
  await asha.getByRole('button', { name: 'Send rating' }).click();
  await expect(asha.getByText('Thank you. Spice Garden reads every rating.')).toBeVisible();
  await owner.getByRole('link', { name: 'Floor', exact: true }).click();
  await expect(owner.getByText('0 parties, 0 of 6 tables')).toBeVisible();

  // ── A pause reaches a phone that opens the menu ──
  await qrSettings();
  await owner.getByRole('button', { name: '30 minutes' }).click();
  await expect(owner.getByText(/^Paused until/)).toBeVisible();
  await asha.reload();
  await expect(asha.getByText(/Please order with our staff/)).toBeVisible();
  await expect(asha.getByRole('button', { name: 'Add Paneer Tikka' })).toHaveCount(0);
  await picture(asha, '67-guest-paused');
  await owner.setViewportSize(PHONE);
  await picture(owner, '68-phone-settings-qr');
  await owner.getByRole('button', { name: 'Code of table 3' }).click();
  await picture(owner, '69-phone-code');
  await dialog.getByRole('button', { name: 'Someone misuses this code' }).click();
  await dialog.getByRole('button', { name: 'Replace the code of table 3' }).click();
  await expect(dialog.getByRole('button', { name: 'Someone misuses this code' })).toBeVisible();
  await asha.reload();
  await expect(asha.getByRole('heading', { name: 'This code does not work' })).toBeVisible();
  expect(errors).toEqual([]);
});
