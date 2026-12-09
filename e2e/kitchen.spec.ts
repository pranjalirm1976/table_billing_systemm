// An evening in the kitchen: tickets on the wall screen, slips from a real print agent,
// a dish that ran out, and a printer that was unplugged.
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { category, dish } from '../apps/api/test/shapes.ts';
import { Agent, enrol } from '../apps/print-agent/src/agent.ts';
import { finishSignUp, open, POS, picture, startSignUp } from './helpers.ts';

const TABLET = { width: 1280, height: 800 };

/** A printer on port 9100, as far as the agent can tell: it has paper and keeps what it gets. */
class FakePrinter {
  prints: string[] = [];
  port = 0;
  #server: net.Server | null = null;
  async plugIn() {
    const server = net.createServer((socket) => {
      const chunks: Buffer[] = [];
      socket.on('data', (data: Buffer) => {
        let chunk = data;
        if (chunk[0] === 0x10 && chunk[1] === 0x04) {
          socket.write(Buffer.from([0x12]));
          chunk = chunk.subarray(3);
        }
        if (chunk.length) chunks.push(chunk);
      });
      socket.on('end', () => {
        const all = Buffer.concat(chunks);
        if (all.length) this.prints.push(all.toString('latin1'));
        socket.end();
      });
    });
    this.#server = server;
    await new Promise<void>((resolve) => server.listen(this.port, '127.0.0.1', resolve));
    this.port = (server.address() as net.AddressInfo).port;
  }
  unplug() {
    return new Promise((resolve) => this.#server?.close(resolve));
  }
  printed(text: string) {
    return this.prints.filter((p) => p.includes(text)).length;
  }
}

const api = (page: Page) => ({
  // biome-ignore lint/suspicious/noExplicitAny: test code reads many shapes
  async post(path: string, data: object): Promise<any> {
    const headers = { origin: POS, 'idempotency-key': randomUUID() };
    const response = await page.request.post(`${POS}/v1${path}`, { data, headers });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json().catch(() => ({}));
  },
  // biome-ignore lint/suspicious/noExplicitAny: test code reads many shapes
  get: async (path: string): Promise<any> => (await page.request.get(`${POS}/v1${path}`)).json(),
});

/** Connects the kitchen's tablet through the owner's settings, and signs the cook in. */
async function kitchenScreen(browser: Browser, owner: Page) {
  await owner.getByRole('link', { name: 'Settings', exact: true }).click();
  await owner.getByRole('button', { name: 'Add device' }).click();
  const dialog = owner.getByRole('dialog');
  await dialog.getByLabel('Name').fill('Kitchen wall');
  await dialog.getByLabel('Used as').selectOption('kds');
  await dialog.getByRole('button', { name: 'Get code' }).click();
  const code = (await dialog.locator('.text-4xl').textContent()) ?? '';
  const screen = await open(browser, POS, TABLET);
  await screen.getByRole('button', { name: 'Connect this device with a code' }).click();
  await screen.getByLabel('Code').fill(code);
  await screen.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(dialog.getByText('Kitchen wall is connected.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await screen.getByRole('button', { name: /Sunil/ }).click();
  await screen.keyboard.type('2468');
  await screen.getByRole('button', { name: 'Enter', exact: true }).click();
  return screen;
}

test('the kitchen cooks from its screen and the printer prints each slip once', async ({ browser }) => {
  const email = `owner-${randomUUID().slice(0, 8)}@example.test`;
  const owner = await open(browser, POS);
  const errors: string[] = [];
  const watch = (page: Page) => page.on('pageerror', (error) => errors.push(error.message));
  watch(owner);
  await startSignUp(owner, 'Spice Garden', email);
  await finishSignUp(owner, email);
  const call = api(owner);
  const branchId: string = (await call.get('/auth/me')).branches[0].id;

  // ── A tandoor station with its own dishes; the rest goes to the main kitchen ──
  const { station } = await call.post('/kitchen/stations', {
    branch_id: branchId,
    name: 'Tandoor',
    late_after_minutes: 12,
  });
  const breads = await call.post('/menu/categories', category('Tandoor'));
  const mains = await call.post('/menu/categories', category('Mains'));
  const add = (categoryId: string, name: string, rupees: number, stationId: string | null = null) =>
    call.post(
      '/menu/items',
      dish(categoryId, name, {
        variants: [{ name: 'Regular', price_paise: rupees * 100 }],
        station: { branch_id: branchId, station_id: stationId },
      }),
    );
  await add(breads.id, 'Paneer Tikka', 280, station.id);
  await add(breads.id, 'Butter Naan', 60, station.id);
  await add(mains.id, 'Dal Makhani', 220);
  await call.post('/tables', { branch_id: branchId, area_id: null, seats: 4, labels: ['1', '2', '3', '4'] });
  const { roles } = await call.get('/roles');
  const role = (key: string) => roles.find((r: { key: string }) => r.key === key).id;
  await call.post('/staff', { display_name: 'Sunil', role_id: role('kitchen'), branch_ids: [branchId], pin: '2468' });

  // ── The printer and the print agent, set up from the settings ──
  const printer = new FakePrinter();
  await printer.plugIn();
  await owner.getByRole('link', { name: 'Settings', exact: true }).click();
  await owner.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: 'Printers' }).click();
  await owner.getByRole('button', { name: 'Add printer' }).click();
  const dialog = owner.getByRole('dialog');
  await dialog.getByLabel('Name').fill('Tandoor printer');
  await dialog.getByLabel('Address').fill(`127.0.0.1:${printer.port}`);
  await dialog.getByLabel('Prints').selectOption({ label: 'Kitchen slips for Tandoor' });
  await dialog.getByRole('button', { name: 'Add printer' }).click();
  await expect(owner.getByText('Nothing printed yet')).toBeVisible();
  await owner.getByRole('button', { name: 'Connect a print agent' }).click();
  await dialog.getByLabel('Name').fill('Counter computer');
  await dialog.getByRole('button', { name: 'Get code' }).click();
  const command = (await dialog.locator('pre').textContent()) ?? '';
  const [, address = '', code = ''] = command.match(/enrol (\S+) (\S+)/) ?? [];
  const agent = new Agent({ api: address, secret: await enrol(address, code), wait: 5, log: () => {} });
  void agent.start();
  await expect(dialog.getByText('Counter computer is connected.')).toBeVisible({ timeout: 40_000 });
  await dialog.getByRole('button', { name: 'Close' }).click();
  await picture(owner, '80-printer-settings');

  // ── The cook's tablet opens on the kitchen screen ──
  const screen = await kitchenScreen(browser, owner);
  watch(screen);
  await expect(screen.getByText('Nothing to cook.', { exact: false })).toBeVisible();
  await expect(screen.getByText('Live', { exact: true })).toBeVisible();

  // ── A waiter sends one order with dishes for both stations ──
  const menu = await call.get(`/menu?branch_id=${branchId}`);
  const variant = (name: string) => menu.dishes.find((d: { name: string }) => d.name === name).variants[0].id as string;
  const floor = await call.get(`/branches/${branchId}/floor`);
  const tableId = (label: string) => floor.tables.find((t: { label: string }) => t.label === label).id as string;
  const order = (label: string, items: { name: string; quantity?: number; note?: string }[]) =>
    call.post('/orders', {
      client_request_id: randomUUID(),
      table_id: tableId(label),
      session_id: null,
      guest_count: null,
      items: items.map((item) => ({
        variant_id: variant(item.name),
        quantity: item.quantity ?? 1,
        option_ids: [],
        instructions: item.note ?? null,
      })),
      taken_seconds_ago: 0,
      taken_by: null,
    });
  await order('2', [
    { name: 'Paneer Tikka', note: 'No onion' },
    { name: 'Butter Naan', quantity: 3 },
    { name: 'Dal Makhani' },
  ]);
  const tandoor = screen.getByRole('article', { name: 'Table 2' }).filter({ hasText: 'Tandoor' });
  await expect(tandoor).toContainText('No onion');
  await expect(screen.getByRole('article', { name: 'Table 2' })).toHaveCount(2);
  await expect(screen.getByRole('contentinfo')).toContainText('3 Butter Naan');
  await expect.poll(() => printer.printed('Paneer Tikka')).toBe(1);
  await picture(screen, '81-kitchen-all-stations');

  // ── The tandoor cook keeps to their own station: Start, then Ready ──
  await screen.getByRole('button', { name: 'Tandoor', exact: true }).click();
  await expect(screen.getByRole('article')).toHaveCount(1);
  await screen.getByRole('button', { name: 'Start' }).click();
  await expect(screen.getByRole('article')).toContainText('cooking');
  await screen.getByRole('button', { name: 'Ready' }).click();
  await expect(screen.getByText('Ready, waiting to be carried out')).toBeVisible();
  await picture(screen, '82-kitchen-ready');

  // ── The till hears it; one tap once it is on the table ──
  await owner.getByRole('link', { name: 'Floor', exact: true }).click();
  const ready = owner.locator('section').filter({ hasText: 'Ready in the kitchen' });
  await expect(ready).toContainText('3 × Butter Naan');
  await picture(owner, '83-floor-ready');
  await owner.getByRole('button', { name: 'Served at table 2' }).click();
  await expect(owner.getByText('Ready in the kitchen')).toBeHidden();
  await owner.getByRole('button', { name: /^Table 2, Seated/ }).click();
  await expect(owner.getByText('Served').first()).toBeVisible();

  // ── A wrong tap is taken back within the minute ──
  await screen.getByRole('button', { name: 'All stations' }).click();
  const dal = screen.getByRole('article', { name: 'Table 2' });
  // The tandoor ticket was served and has left the screen.
  await expect(dal).toHaveCount(1);
  await dal.getByRole('button', { name: 'Start' }).click();
  await dal.getByRole('button', { name: 'Undo last tap' }).click();
  await expect(dal.getByRole('button', { name: 'Start' })).toBeVisible();

  // ── The dal has run out ──
  await dal.getByRole('button', { name: 'More for table 2' }).click();
  await screen.getByRole('dialog').getByRole('button', { name: 'Cannot make Dal Makhani' }).click();
  await screen.getByRole('dialog').getByRole('button', { name: 'Cancel Dal Makhani' }).click();
  await expect(screen.getByText('Nothing to cook.', { exact: false })).toBeVisible();
  await owner.getByRole('link', { name: 'Floor', exact: true }).click();
  await owner.getByRole('link', { name: 'Sold out', exact: true }).click();
  await expect(owner.getByRole('main')).toContainText('Dal Makhani');

  // ── The printer's cable comes out during service ──
  await printer.unplug();
  await order('3', [{ name: 'Butter Naan', quantity: 2 }]);
  const problem = screen.getByRole('alert').filter({ hasText: 'did not print on Tandoor printer' });
  await expect(problem).toBeVisible({ timeout: 30_000 });
  await expect(owner.getByRole('alert').filter({ hasText: 'did not print on Tandoor printer' })).toBeVisible({
    timeout: 40_000,
  });
  await picture(screen, '84-kitchen-print-failed');
  await printer.plugIn();
  await problem.getByRole('button', { name: 'Print again' }).click();
  await expect(problem).toBeHidden();
  await expect.poll(() => printer.prints.filter((p) => p.includes('Table 3')).length, { timeout: 20_000 }).toBe(1);

  await agent.stop();
  await printer.unplug();
  expect(errors).toEqual([]);
});
